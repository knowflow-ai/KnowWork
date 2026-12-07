/**
 * 业务服务沙箱内部接口的测试桩（/internal/extensions/sandbox/{exec,stat,read,list,write,delete}）。
 * 每个令牌对应一个会话；请求里的路径是工作区路径（相对写法，根是空串，同真实业务服务的 workpath.decode），
 * 对到一个本地临时目录（扮演容器的 /workspace），exec 真的在那里跑。
 * 只为验证宿主侧的远程执行器接线，容器本身的行为由业务服务的测试负责。
 *
 * 给了 ssh.containers（会话 → 容器名）时另提供流式执行的两个接口，照业务服务的做法落到真实容器：
 * ssh-identity 读容器的主机公钥，WebSocket /ssh 装好临时公钥后接到 `docker exec -i <容器> sshd -i`。
 */

import { createServer } from 'node:http'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { WebSocketServer } from 'ws'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'

const SSHD = ['/usr/sbin/sshd', '-i', '-f', '/etc/ssh/sshd_config_kw']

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

/**
 * 官方执行环境的守护进程管道（同业务服务的 environment_pipe）：没给 environment 时同不提供执行环境的部署（镜像旧、关了开关），收下连接后以 4409
 * 关掉（宿主据此只走老路）；给了 environment.containers（会话 → 容器名）就 `docker exec -i` 起守护进程、原样转发字节。
 * environment.daemon 是起守护进程的命令（默认用沙箱镜像里的 node 与 /opt/dsh-environment/daemon.js）。
 * environment.refuse 设了关闭码时，新连接收下后以它关掉（模拟业务服务的连接数满了：1011）；environment.sockets 是开着的管道，
 * 测试可以把它们关掉（模拟业务服务重启）。请求记录的 body.digest 是宿主带来的守护进程摘要。
 */
function environmentEndpoint(environment, sessionsByToken, requests) {
  const wss = new WebSocketServer({ noServer: true })
  return (req, socket, head) => {
    const session = sessionsByToken[(req.headers.authorization ?? '').replace(/^Bearer /, '')]
    requests.push({ operation: 'environment', session, body: { digest: req.headers['x-knowwork-environment-digest'] } })
    wss.handleUpgrade(req, socket, head, ws => {
      if (session === undefined) return ws.close(4401)
      if (environment?.containers?.[session] === undefined) return ws.close(4409)
      if (environment.refuse !== undefined) return ws.close(environment.refuse)
      environment.sockets?.add(ws)
      ws.on('close', () => environment.sockets?.delete(ws))
      const daemon = environment.daemon ?? ['node', '/opt/dsh-environment/daemon.js']
      const child = spawn('docker', ['exec', '-i', '-w', '/workspace', environment.containers[session], ...daemon,
        'serve', '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'] })
      child.stdout.on('data', chunk => ws.send(chunk))
      child.on('exit', () => ws.close())
      ws.on('message', data => child.stdin.write(data))
      ws.on('close', () => child.stdin.end())
    })
  }
}

export async function startSandboxStub({ sessionsByToken, ssh, environment }) {
  const workspaces = new Map()
  const requests = []
  const workspaceOf = sessionId => {
    if (!workspaces.has(sessionId)) workspaces.set(sessionId, mkdtempSync(join(tmpdir(), 'kw-sbx-')))
    return workspaces.get(sessionId)
  }
  const local = (sessionId, path) => {
    if (typeof path !== 'string' || path.startsWith('/')) return undefined
    const normal = path === '' ? '' : posix.normalize(path).replace(/\/+$/, '')
    if (normal === '..' || normal.startsWith('../')) return undefined
    return join(workspaceOf(sessionId), normal === '.' ? '' : normal)
  }
  const statOf = (file, follow) => {
    let info
    try {
      info = follow ? statSync(file) : lstatSync(file)
    } catch {
      return null
    }
    const kind = info.isSymbolicLink() ? 'l' : info.isFile() ? 'f' : info.isDirectory() ? 'd' : 'o'
    return { kind, size: info.size, version: `${info.mtimeMs}:${info.ino}:${info.size}` }
  }

  const handlers = {
    exec: (session, body) => new Promise(resolve => {
      const cwd = local(session, body.cwd)
      mkdirSync(cwd, { recursive: true })
      execFile(body.argv[0], body.argv.slice(1), { cwd, env: { PATH: process.env.PATH, ...body.env } }, (error, stdout, stderr) => {
        resolve({ exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr, timedOut: false, truncated: false })
      })
    }),
    stat: (session, body) => ({ stat: statOf(local(session, body.path), body.follow !== false) }),
    // 同业务服务的 read：顺带返回 stat（版本号与 stat 一致），不存在、是目录照 stat 的错误码报
    read: (session, body) => {
      const file = local(session, body.path)
      const stat = statOf(file, true)
      if (stat === null) throw Object.assign(new Error('文件不存在'), { code: 'not_found' })
      if (stat.kind === 'd') throw Object.assign(new Error('该路径是目录'), { code: 'is_directory', status: 400 })
      const data = readFileSync(file)
      return { size: data.length, data: data.subarray(body.offset, body.offset + body.length).toString('base64'), stat }
    },
    list: (session, body) => ({
      entries: readdirSync(local(session, body.path)).sort().map(name => {
        const stat = statOf(join(local(session, body.path), name), false)
        return { name, kind: stat.kind, size: stat.size }
      }),
    }),
    write: (session, body) => {
      const file = local(session, body.path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, Buffer.from(body.data, 'base64'))
      return { stat: statOf(file, true) }
    },
    // 同业务服务的 delete：只删文件，不在、是目录照错误码报
    delete: (session, body) => {
      const file = local(session, body.path)
      const stat = statOf(file, false)
      if (stat === null) throw Object.assign(new Error('文件不存在'), { code: 'not_found' })
      if (stat.kind === 'd') throw Object.assign(new Error('该路径是目录'), { code: 'is_directory', status: 400 })
      rmSync(file)
      return {}
    },
  }

  const streaming = ssh === undefined ? undefined : sshEndpoints(ssh.containers, sessionsByToken, requests)
  if (streaming !== undefined) handlers['ssh-identity'] = session => streaming.identity(session)

  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    const operation = req.url.split('/').pop()
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '')
    const session = sessionsByToken[token]
    requests.push({ operation, token, body })
    const reply = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
    if (session === undefined) return reply(401, { error: { code: 'unauthorized', message: '令牌无效' } })
    if (body.path !== undefined && local(session, body.path) === undefined) {
      return reply(403, { error: { code: 'permission_denied', message: '只能访问本会话工作目录下的路径' } })
    }
    try {
      reply(200, await handlers[operation](session, body))
    } catch (error) {
      reply(error.status ?? 404, { error: { code: error.code ?? 'not_found', message: String(error.message) } })
    }
  })
  const environmentPipe = environmentEndpoint(environment, sessionsByToken, requests)
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.endsWith('/environment')) return environmentPipe(req, socket, head)
    if (streaming !== undefined) return streaming.upgrade(req, socket, head)
    socket.destroy()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/internal/extensions/sandbox`,
    requests,
    workspaceOf,
    // 收工时删掉各会话的临时工作目录：留着会被后来的智能体当成工作区找到（出过：造技能时 find 到这里、把文件写了进来）
    close: () => new Promise(resolve => server.close(resolve))
      .then(() => { for (const dir of workspaces.values()) rmSync(dir, { recursive: true, force: true }) }),
  }
}
