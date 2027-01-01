/**
 * 会话沙箱：真实宿主（服务端配置档）+ 真实会话容器 + 容器里的官方守护进程。宿主的 ctx.fs、ctx.subprocess 就是这段对话的容器，
 * 都经执行环境（session-environment.mjs）连进守护进程；第一次文件操作或命令时才连管道。
 *
 * - 业务服务的守护进程管道由 sandbox-stub 扮演：照业务服务的做法 `docker exec -i -w /workspace <容器> … daemon serve --stdio`，
 *   直接在容器的 /workspace 里核对结果，Docker 引擎在虚拟机里时也不用共享测试机的临时目录；
 * - 要 Docker 与沙箱镜像（带 Node 24 与 /opt/dsh-environment/daemon.js，KNOWWORK_TEST_SANDBOX_IMAGE 可换）。CI 不跑；
 *   不要 Docker 的同类用例在 remote-exec.test.mjs（守护进程在本机临时目录起）。
 *
 * 跑法：cd runtime-host && node --test --test-timeout=300000 tests/session-environment.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'
import { startSandboxStub } from './support/sandbox-stub.mjs'

const IMAGE = process.env.KNOWWORK_TEST_SANDBOX_IMAGE ?? 'knowwork-sandbox:dev'
const TOKEN = 'environment-token-'.padEnd(40, 'e')
const SESSION = 'env-1'
// 同 server/src/knowwork_server/profile/facts.py 的 IM_TOOLS：不是个人助理的对话 deny 掉官方 IM 的 im_* 工具
const IM_TOOLS = ['im_history', 'im_members', 'im_read', 'im_read_file', 'im_read_image', 'im_reply', 'im_send', 'im_send_file']
// 与业务服务 containers.CAPABILITIES、scripts._ENTRY 一致
const CAPABILITIES = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETGID', 'SETUID', 'KILL']
const ENTRY = 'touch /var/lib/knowwork-sandbox-activity 2>/dev/null; chmod 666 /var/lib/knowwork-sandbox-activity 2>/dev/null; '
  + 'mkdir -p /workspace/input 2>/dev/null; if [ -n "$KW_SESSION_ROOT" ]; then mkdir -p "$(dirname "$KW_SESSION_ROOT")" && '
  + 'ln -sfn /workspace "$KW_SESSION_ROOT"; fi; exec sleep infinity'

const docker = args => execFileSync('docker', args, { encoding: 'utf8' }).trim()

function missing() {
  try {
    docker(['image', 'inspect', IMAGE])
    docker(['run', '--rm', '--network', 'none', '--entrypoint', 'sh', IMAGE, '-c',
      '[ -r /opt/dsh-environment/daemon.js ] && node -e "process.exit(+process.versions.node.split(\'.\')[0] >= 24 ? 0 : 1)"'])
    return false
  } catch {
    return `没有 Docker 或镜像 ${IMAGE}（要带 Node 24 与官方守护进程）`
  }
}

function startContainer() {
  const name = `kw-env-test-${process.pid}-${Date.now() % 100000}`
  docker(['run', '-d', '--name', name, '--label', 'knowwork.test=session-environment', '--init', '--cap-drop', 'ALL',
    ...CAPABILITIES.flatMap(cap => ['--cap-add', cap]), '--security-opt', 'no-new-privileges', '--network', 'none',
    '--pids-limit', '512', '-m', '1g', '-e', `KW_SESSION_ROOT=/sessions/${SESSION}`,
    '--entrypoint', '/bin/sh', IMAGE, '-c', ENTRY])
  return { name, remove: () => { try { docker(['rm', '-f', name]) } catch { /* 已删 */ } } }
}

const chats = gateway => gateway.requests.filter(r => r.path.endsWith('/chat/completions'))
const toolResults = gateway => chats(gateway).at(-1).body.messages.filter(m => m.role === 'tool').map(m => String(m.content))

async function setup(script, { unavailable = false } = {}) {
  let container
  const environment = {
    containers: new Proxy({}, { get: (_target, session) => (session === SESSION ? container?.name : undefined) }),
    sockets: new Set(),
    unavailable,
  }
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: SESSION }, environment })
  container = startContainer()
  const gateway = await startOpenAiStub(typeof script === 'function' ? { pick: script } : { script })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-env-0001-aaaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
    KNOWWORK_LOG_LEVEL: 'info',
  })
  assert.equal((await host.call('POST', '/v1/sessions', { sessionId: SESSION, tools: { token: TOKEN },
    policy: { deny: IM_TOOLS } })).status, 201)
  let positions  // 接着上一轮读事件：不带的话从头读，第二轮会撞上第一轮的结束
  const ask = async text => {
    await host.call('POST', `/v1/sessions/${SESSION}/messages`, { text })
    positions = (await collectEvents(host, SESSION, isTurnEnd, { after: positions, timeoutMs: 120_000 })).positions
  }
  const pipes = () => sandbox.requests.filter(r => r.operation === 'environment')
  const close = async () => {
    await host.stop?.()
    await Promise.all([gateway.close?.(), tools.close()])
    container.remove()
    await sandbox.close()
  }
  return { sandbox, environment, container, gateway, host, ask, pipes, close }
}

const report = env => `工具结果：\n${toolResults(env.gateway).map(text => text.slice(0, 400)).join('\n---\n')}\n`
  + `宿主输出：\n${env.host.stdout().slice(-3000)}\n${env.host.stderr().slice(-5000)}`

test('容器里：只问答不连管道；写读改、bash、present 都经守护进程，路径照宿主写法；子智能体用同一个容器', { skip: missing() }, async () => {
  // 子智能体在后台跑，它的请求（消息很少）单独一套脚本
  const root = [
    { text: '你好' },
    { tool: 'write', args: { file_path: 'notes.txt', content: '第一行\n' } },
    { tool: 'read', args: { file_path: 'notes.txt' } },
    { tool: 'edit', args: { file_path: '/workspace/notes.txt', old_string: '第一行', new_string: '第二行' } },
    { tool: 'bash', args: { command: 'cat notes.txt; pwd; ls /sessions', description: '看文件与目录' } },
    { tool: 'write', args: { file_path: 'out/report.md', content: '# 报告\n' } },
    { tool: 'present', args: { files: [{ path: 'out/report.md' }] } },
    { tool: 'subagent', args: { description: '子任务', prompt: '读 notes.txt' } },
    { tool: 'wait_agent', args: { timeout_ms: 30000 } },
    { text: '完成' },
  ]
  const child = [
    { tool: 'bash', args: { command: 'cat notes.txt', description: '子读文件' } },
    { text: '子完成' },
  ]
  let next = 0
  let childNext = 0
  const env = await setup(body => (next >= 8 && body.messages.length < 12
    ? child[Math.min(childNext++, child.length - 1)] : root[Math.min(next++, root.length - 1)]))
  try {
    await env.ask('你好')
    assert.equal(env.pipes().length, 0, '只问答连了管道（会起容器）')
    await env.ask('干活')
    const results = toolResults(env.gateway)
    assert.equal(execFileSync('docker', ['exec', env.container.name, 'cat', '/workspace/notes.txt'], { encoding: 'utf8' }), '第二行\n')
    assert.ok(!results.some(text => /has not been read|FS_NOT_OBSERVED/.test(text)), results.join(' | '))
    assert.ok(results[1].includes('/sessions/env-1/notes.txt'), `read 给模型的路径照宿主写法：${results[1]}`)
    assert.ok(results[3].includes('第二行') && results[3].includes('/workspace') && results[3].includes(SESSION), `bash：${results[3]}`)
    assert.ok(results[5].includes('Presented /sessions/env-1/out/report.md'), `present 交给业务服务的路径：${results[5]}`)
    const childRead = chats(env.gateway).flatMap(r => r.body.messages.filter(m => m.role === 'tool').map(m => String(m.content)))
      .find(text => text.includes('第二行') && !text.includes('/workspace'))
    assert.ok(childRead !== undefined, '子智能体没读到父会话改过的文件')
    assert.equal(env.pipes().length, 1, '整段对话（含子智能体）只开一次管道')
    const lib = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-exec-host')))
    const digest = createHash('sha256').update(readFileSync(join(lib, 'daemon.js'))).digest('hex')
    assert.equal(env.pipes()[0].body.digest, digest, '连管道带上宿主这份守护进程的摘要')
    // 桩只转发字节。即使两版协议相同，真实业务服务也会拒绝守护进程摘要不同的旧容器。
    const [installed] = docker(['exec', env.container.name, 'sha256sum', '/opt/dsh-environment/daemon.js']).split(' ')
    assert.equal(installed, digest, '沙箱镜像里的守护进程应和宿主安装的文件一致')
  } catch (error) {
    console.log(report(env))
    throw error
  } finally {
    await env.close()
  }
})

test('部署不支持（业务服务以 4409 关掉管道）：工具如实报错、日志提示更新沙箱镜像，宿主不退出', { skip: missing() }, async () => {
  const env = await setup([
    { tool: 'bash', args: { command: 'echo x', description: '跑' } },
    { text: '完成' },
  ], { unavailable: true })
  try {
    await env.ask('跑')
    const [result] = toolResults(env.gateway)
    assert.ok(!result.includes('x\n') && /4409|unreachable|连不上|关掉/i.test(result), `工具结果：${result}`)
    assert.ok(env.host.stderr().includes('请按升级说明更新沙箱镜像'), '日志写明部署不支持的原因')
    assert.equal((await env.host.call('GET', '/v1/sessions/' + SESSION)).status, 200, '宿主还活着')
  } catch (error) {
    console.log(report(env))
    throw error
  } finally {
    await env.close()
  }
})

test('管道断了、重连一时建不起来（1011）：这次的命令报错，恢复后下一次照常（官方登记表自己重连）', { skip: missing() }, async () => {
  const env = await setup([
    { tool: 'bash', args: { command: 'echo 一', description: '先用一次容器' } },
    { text: '好' },
    { tool: 'bash', args: { command: 'echo 二', description: '重连被拒的这次' } },
    { text: '好' },
    { tool: 'bash', args: { command: 'echo 三', description: '恢复以后' } },
    { text: '完成' },
  ])
  try {
    await env.ask('先用一次容器')
    // 业务服务重启（管道断了），重连时连接数满了
    env.environment.refuse = 1011
    for (const ws of env.environment.sockets) ws.close(1012)
    await env.ask('再跑一条')
    assert.ok(!toolResults(env.gateway).at(-1).includes('二\n'), '被拒的这次不该跑成')
    delete env.environment.refuse
    await env.ask('恢复了再跑')
    assert.ok(toolResults(env.gateway).at(-1).includes('三'), `恢复后命令照常：${toolResults(env.gateway).at(-1)}`)
  } catch (error) {
    console.log(report(env))
    throw error
  } finally {
    await env.close()
  }
})
