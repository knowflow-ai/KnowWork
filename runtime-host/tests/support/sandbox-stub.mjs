/**
 * 业务服务沙箱内部接口的测试桩：会话沙箱的守护进程管道（WS /internal/extensions/sandbox/environment，同业务服务的 environment_pipe），
 * 打开流式执行时另有 ssh-identity 与 WS /ssh。每个令牌对应一个会话。
 *
 * 守护进程管道默认在本机起官方守护进程（`node …/dsh-environment/lib/daemon.js serve --stdio`），工作目录是这个会话的本地临时目录
 * （扮演容器的 /workspace），文件与命令真的落在那里，不需要 Docker；给了 environment.containers（会话 → 容器名）时照业务服务的做法
 * `docker exec -i -w /workspace <容器> …` 起容器里的守护进程。只为验证宿主侧的接线，容器本身的行为由业务服务的测试负责。
 *
 * - environment.unavailable：收下连接后以 4409 关掉（同部署不支持：沙箱镜像旧、守护进程和宿主不是同一版）；
 * - environment.refuse：设了关闭码时新连接收下后以它关掉（模拟业务服务的连接数满了：1011）；
 * - environment.env(session, skills)：守护进程的环境变量（扮演业务服务按加载过的技能放的凭据）；
 * - environment.sockets：开着的管道，测试可以把它们关掉（模拟业务服务重启）；
 * - requests 里的 environment 记录带宿主报的守护进程摘要（body.digest）与加载过的技能（body.skills）。
 *
 * 给了 ssh.containers（会话 → 容器名）时另提供流式执行的两个接口，照业务服务的做法落到真实容器：
 * ssh-identity 读容器的主机公钥，WebSocket /ssh 装好临时公钥后接到 `docker exec -i <容器> sshd -i`。
 */

import { createServer } from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { WebSocketServer } from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SSHD = ['/usr/sbin/sshd', '-i', '-f', '/etc/ssh/sshd_config_kw']
const LOCAL_DAEMON = join(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-environment'))), 'daemon.js')

/** 流式执行的两个接口（同业务服务的 ssh_pipe）：登录账号固定 root（沙箱默认的执行账号）。 */
function sshEndpoints(containers, sessionsByToken, requests) {
  const identity = session => {
    const container = containers[session]
    const [user, hostKey] = execFileSync('docker', ['exec', container, 'sh', '-c',
      'getent passwd root | cut -d: -f1; cut -d" " -f1-2 /etc/ssh/ssh_host_ed25519_key.pub'], { encoding: 'utf8' }).trim().split('\n')
    return { user, hostKey }
  }
  const wss = new WebSocketServer({ noServer: true })
  const upgrade = (req, socket, head) => {
    const session = sessionsByToken[(req.headers.authorization ?? '').replace(/^Bearer /, '')]
    const key = req.headers['x-knowwork-ssh-key']
    requests.push({ operation: 'ssh', session, key })
    if (session === undefined || !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(key ?? '')) return socket.destroy()
    const container = containers[session]
    execFileSync('docker', ['exec', container, 'sh', '-c',
      'umask 022; mkdir -p /etc/ssh/kw_authorized_keys && printf "%s\n" "$1" > /etc/ssh/kw_authorized_keys/root', 'kw', key])
    wss.handleUpgrade(req, socket, head, ws => {
      const sshd = spawn('docker', ['exec', '-i', container, ...SSHD], { stdio: ['pipe', 'pipe', 'ignore'] })
      sshd.stdout.on('data', chunk => ws.send(chunk))
      sshd.on('exit', () => ws.close())
      ws.on('message', data => sshd.stdin.write(data))
      ws.on('close', () => sshd.stdin.end())
    })
  }
  return { identity, upgrade }
}

/** 宿主报的加载过的技能：逗号分隔、逐个转义（同业务服务的解析） */
const skillsOf = header => (header ?? '').split(',').filter(Boolean).map(name => decodeURIComponent(name))

function startDaemon(environment, session, workspace, env) {
  const container = environment?.containers?.[session]
  if (container !== undefined) {
    const daemon = environment.daemon ?? ['node', '/opt/dsh-environment/daemon.js']
    const pairs = Object.entries(env).map(([key, value]) => `${key}=${value}`)
    return spawn('docker', ['exec', '-i', '-w', '/workspace', container, '/usr/bin/env', ...pairs, ...daemon, 'serve', '--stdio'],
      { stdio: ['pipe', 'pipe', 'ignore'] })
  }
  return spawn(process.execPath, [LOCAL_DAEMON, 'serve', '--stdio'], {
    cwd: workspace, stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH, HOME: workspace, ...env },
  })
}

function environmentEndpoint(environment, sessionsByToken, requests, workspaceOf) {
  const wss = new WebSocketServer({ noServer: true })
  const open = new Set()
  const upgrade = (req, socket, head) => {
    const session = sessionsByToken[(req.headers.authorization ?? '').replace(/^Bearer /, '')]
    const skills = skillsOf(req.headers['x-knowwork-skills'])
    requests.push({ operation: 'environment', session, body: { digest: req.headers['x-knowwork-environment-digest'], skills } })
    wss.handleUpgrade(req, socket, head, ws => {
      if (session === undefined) return ws.close(4401)
      if (environment?.unavailable) return ws.close(4409)
      if (environment?.refuse !== undefined) return ws.close(environment.refuse)
      environment?.sockets?.add(ws)
      const child = startDaemon(environment, session, workspaceOf(session), environment?.env?.(session, skills) ?? {})
      const pipe = { ws, child }
      open.add(pipe)
      child.stdout.on('data', chunk => ws.send(chunk))
      child.on('exit', () => ws.close())
      ws.on('message', data => child.stdin.write(data))
      ws.on('close', () => {
        open.delete(pipe)
        environment?.sockets?.delete(ws)
        child.stdin.end()
      })
    })
  }
  /** 收工：关掉还开着的管道与守护进程（宿主闲置十分钟才断开，等它的话 server.close 一直不返回） */
  const closeAll = () => {
    for (const { ws, child } of open) {
      ws.terminate()
      child.kill()
    }
    open.clear()
  }
  return { upgrade, closeAll }
}

export async function startSandboxStub({ sessionsByToken, ssh, environment }) {
  const workspaces = new Map()
  const requests = []
  const workspaceOf = sessionId => {
    if (!workspaces.has(sessionId)) workspaces.set(sessionId, mkdtempSync(join(tmpdir(), 'kw-sbx-')))
    return workspaces.get(sessionId)
  }

  const streaming = ssh === undefined ? undefined : sshEndpoints(ssh.containers, sessionsByToken, requests)

  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* 只有 ssh-identity，不看请求体 */ }
    const operation = req.url.split('/').pop()
    const session = sessionsByToken[(req.headers.authorization ?? '').replace(/^Bearer /, '')]
    requests.push({ operation, session })
    const reply = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
    if (session === undefined) return reply(401, { error: { code: 'unauthorized', message: '令牌无效' } })
    if (operation !== 'ssh-identity' || streaming === undefined) return reply(404, { error: { code: 'not_found', message: '没有这个接口' } })
    try {
      reply(200, streaming.identity(session))
    } catch (error) {
      reply(503, { error: { code: 'unavailable', message: String(error.message) } })
    }
  })
  const environmentPipe = environmentEndpoint(environment, sessionsByToken, requests, workspaceOf)
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.endsWith('/environment')) return environmentPipe.upgrade(req, socket, head)
    if (streaming !== undefined) return streaming.upgrade(req, socket, head)
    socket.destroy()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/internal/extensions/sandbox`,
    requests,
    workspaceOf,
    // 收工时删掉各会话的临时工作目录：留着会被后来的智能体当成工作区找到（出过：造技能时 find 到这里、把文件写了进来）
    close: () => new Promise(resolve => { environmentPipe.closeAll(); server.close(resolve) })
      .then(() => { for (const dir of workspaces.values()) rmSync(dir, { recursive: true, force: true }) }),
  }
}
