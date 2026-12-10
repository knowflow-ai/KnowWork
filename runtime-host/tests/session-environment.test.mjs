/**
 * 会话沙箱走官方执行环境（session-environment.mjs）：真实宿主（服务端配置档，
 * 已挂官方 dsh-environment、dsh-tool-environment 与我们的插件），会话容器按线上姿态起，守护进程是真的。
 *
 * - 业务服务的沙箱接口由 sandbox-stub 扮演：它的会话工作目录挂成容器的 /workspace，走执行环境的与走老路的看到同一份文件；
 *   守护进程管道照业务服务的做法起 `docker exec -i … daemon serve --stdio`；
 * - 要 Docker 与沙箱镜像；镜像还是 Node 22、没带守护进程时，给 KNOWWORK_TEST_ENVIRONMENT_DIR（里面要有 Linux 版 node 24
 *   与 daemon-1.js，只读挂到容器的 /opt/env）。CI 不跑。
 *
 * 跑法：cd runtime-host && KNOWWORK_TEST_ENVIRONMENT_DIR=<目录> node --test --test-timeout=300000 tests/session-environment.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub, bizTool } from './support/tools-stub.mjs'
import { startSandboxStub } from './support/sandbox-stub.mjs'
import { publishedSkill, startSkillsStub } from './support/skills-stub.mjs'

const IMAGE = process.env.KNOWWORK_TEST_SANDBOX_IMAGE ?? 'knowwork-sandbox:dev'
const ENV_DIR = process.env.KNOWWORK_TEST_ENVIRONMENT_DIR
const TOKEN = 'environment-token-'.padEnd(40, 'e')
const SKILLS_TOKEN = 'environment-skills-'.padEnd(40, 's')
const SESSION = 'env-1'
// 同 server/src/knowwork_server/profile/facts.py 的 IM_TOOLS
const IM_TOOLS = ['im_history', 'im_members', 'im_read', 'im_read_file', 'im_read_image', 'im_reply', 'im_send', 'im_send_file']
// 与业务服务 containers.CAPABILITIES、scripts._ENTRY 一致
const CAPABILITIES = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETGID', 'SETUID', 'KILL']
const ENTRY = 'touch /var/lib/knowwork-sandbox-activity 2>/dev/null; chmod 666 /var/lib/knowwork-sandbox-activity 2>/dev/null; '
  + 'mkdir -p /workspace/input 2>/dev/null; if [ -n "$KW_SESSION_ROOT" ]; then mkdir -p "$(dirname "$KW_SESSION_ROOT")" && '
  + 'ln -sfn /workspace "$KW_SESSION_ROOT"; fi; exec sleep infinity'

const docker = args => execFileSync('docker', args, { encoding: 'utf8' }).trim()

function imageHasDaemon() {
  try {
    docker(['run', '--rm', '--network', 'none', '--entrypoint', 'sh', IMAGE, '-c',
      '[ -r /opt/dsh-environment/daemon.js ] && node -e "process.exit(+process.versions.node.split(\'.\')[0] >= 24 ? 0 : 1)"'])
    return true
  } catch {
    return false
  }
}

function missing() {
  try { docker(['image', 'inspect', IMAGE]) } catch { return `没有镜像 ${IMAGE}` }
  if (ENV_DIR !== undefined) {
    return existsSync(join(ENV_DIR, 'node')) && existsSync(join(ENV_DIR, 'daemon-1.js')) ? false
      : 'KNOWWORK_TEST_ENVIRONMENT_DIR 里要有 node 与 daemon-1.js'
  }
  return imageHasDaemon() ? false : `镜像 ${IMAGE} 不带守护进程（重编，或给 KNOWWORK_TEST_ENVIRONMENT_DIR）`
}

function startContainer(workspace) {
  const name = `kw-env-test-${process.pid}-${Date.now() % 100000}`
  docker(['run', '-d', '--name', name, '--label', 'knowwork.test=session-environment', '--init', '--cap-drop', 'ALL',
    ...CAPABILITIES.flatMap(cap => ['--cap-add', cap]), '--security-opt', 'no-new-privileges', '--network', 'none',
    '--pids-limit', '512', '-m', '1g', '-e', `KW_SESSION_ROOT=/sessions/${SESSION}`, '-v', `${workspace}:/workspace`,
    ...(ENV_DIR === undefined ? [] : ['-v', `${ENV_DIR}:/opt/env:ro`]), '--entrypoint', '/bin/sh', IMAGE, '-c', ENTRY])
  return { name, remove: () => { try { docker(['rm', '-f', name]) } catch { /* 已删 */ } } }
}

const lastToolResults = gateway => gateway.requests.filter(r => r.path.endsWith('/chat/completions')).at(-1)
  .body.messages.filter(m => m.role === 'tool').map(m => String(m.content))

async function setup(script, { bizTools = [], available = true, skills = [] } = {}) {
  let container
  const environment = available ? {
    containers: new Proxy({}, { get: (_target, session) => (session === SESSION ? container?.name : undefined) }),
    daemon: ENV_DIR === undefined ? undefined : ['/opt/env/node', '/opt/env/daemon-1.js'],
    sockets: new Set(),
  } : undefined
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: SESSION }, environment })
  container = startContainer(sandbox.workspaceOf(SESSION))
  const gateway = await startOpenAiStub({ script })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: bizTools } })
  const skillsStub = await startSkillsStub({ skillsByToken: { [SKILLS_TOKEN]: skills } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-env-0001-aaaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
    KNOWWORK_SKILLS_BASE_URL: skillsStub.baseUrl,
    KNOWWORK_LOG_LEVEL: 'info',
  })
  // 照业务服务：不是个人助理的对话 deny 掉官方 IM 的 im_* 工具（profile/facts.py 的 IM_TOOLS）。它们挂在宿主全局、
  // 没声明执行环境，留着的话这段对话一直走老路
  assert.equal((await host.call('POST', '/v1/sessions', { sessionId: SESSION, tools: { token: TOKEN },
    skills: { token: SKILLS_TOKEN }, policy: { deny: IM_TOOLS } })).status, 201)
  let positions  // 接着上一轮读事件：不带的话从头读，第二轮会撞上第一轮的结束
  const ask = async text => {
    const before = sandbox.requests.length
    await host.call('POST', `/v1/sessions/${SESSION}/messages`, { text })
    positions = (await collectEvents(host, SESSION, isTurnEnd, { after: positions, timeoutMs: 120_000 })).positions
    return sandbox.requests.slice(before).map(r => r.operation)
  }
  /** 第一次用容器的那轮走老路并在后台选中；等宿主日志里写明选中了再往下 */
  const selected = async () => {
    const started = Date.now()
    while (!env.host.stderr().includes(`执行环境：${SESSION} → session-${SESSION}`)) {
      if (Date.now() - started > 30_000) throw new Error('30 秒内没有选中执行环境')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  const close = async () => {
    await host.stop?.()
    await Promise.all([gateway.close?.(), tools.close(), skillsStub.close()])
    container.remove()
    await sandbox.close()
  }
  const env = { sandbox, environment, workspace: sandbox.workspaceOf(SESSION), gateway, host, ask, selected, close }
  return env
}

const report = env => `工具结果：\n${lastToolResults(env.gateway).map(text => text.slice(0, 400)).join('\n---\n')}\n`
  + `宿主输出：\n${env.host.stdout().slice(-3000)}\n${env.host.stderr().slice(-5000)}`

test('第一次用容器照旧走老路、同时选中执行环境，之后官方工具都经守护进程；业务工具与 present 照常', { skip: missing() }, async () => {
  const env = await setup([
    { tool: 'bash', args: { command: 'printf "第一行\\n" > notes.txt', description: '写文件（老路）' } },
    { text: '写好了' },
    { tool: 'read', args: { file_path: 'notes.txt' } },
    { tool: 'edit', args: { file_path: 'notes.txt', old_string: '第一行', new_string: '第二行' } },
    { tool: 'write', args: { file_path: 'out/report.md', content: '# 报告\n' } },
    { tool: 'bash', args: { command: 'cat notes.txt && ls /sessions', description: '读文件' } },
    { tool: 'kw_lookup', args: { q: '你好' } },
    { tool: 'present', args: { files: [{ path: 'out/report.md' }] } },
    { text: '完成' },
  ], { bizTools: [bizTool('kw_lookup')] })
  try {
    const first = await env.ask('先写个文件')
    assert.deepEqual(first.filter(op => op === 'exec'), ['exec'], `第一次用容器走老路：${first}`)
    await env.selected()
    const operations = await env.ask('接着跑')
    const results = lastToolResults(env.gateway).slice(-6)
    assert.equal(readFileSync(join(env.workspace, 'notes.txt'), 'utf8'), '第二行\n', '老路写、执行环境改的是同一份文件')
    assert.equal(readFileSync(join(env.workspace, 'out/report.md'), 'utf8'), '# 报告\n')
    assert.ok(results[0].includes('第一行'), `read：${results[0]}`)
    assert.ok(results[3].includes('第二行') && results[3].includes(SESSION), `bash：${results[3]}`)
    assert.ok(!results[4].includes('runs only in the local environment'), `业务工具：${results[4]}`)
    assert.ok(!results[5].includes('runs only in the local environment') && results[5].includes('report.md'), `present：${results[5]}`)
    // 只剩 present 的两次 stat：它与执行环境无关（independent），照旧用服务端的 ctx.fs（remote-fs）核对文件
    assert.deepEqual(operations.filter(op => ['exec', 'read', 'write', 'stat', 'list'].includes(op)), ['stat', 'stat'],
      `选中以后 read、edit、write、bash 不再走沙箱 HTTP 接口：${operations}`)
    assert.equal(env.sandbox.requests.filter(r => r.operation === 'environment').length, 1, '守护进程管道只开一次')
  } catch (error) {
    console.log(report(env))
    throw error
  } finally {
    await env.close()
  }
})

test('子智能体跟根会话用同一个容器、同一条执行环境', { skip: missing() }, async () => {
  const env = await setup([
    { tool: 'bash', args: { command: 'true', description: '先用一次容器' } },
    { text: '好' },
    { tool: 'bash', args: { command: 'printf "父写的\\n" > shared.txt', description: '父写文件' } },
    { tool: 'subagent', args: { description: '子任务', prompt: '读 shared.txt' } },
    { tool: 'bash', args: { command: 'cat shared.txt', description: '子读文件' } },
    { text: '子完成' },
    { text: '父完成' },
  ])
  try {
    await env.ask('先用一次容器')
    await env.selected()
    const operations = await env.ask('派个子任务')
    const childResult = env.gateway.requests.filter(r => r.path.endsWith('/chat/completions'))
      .flatMap(r => r.body.messages.filter(m => m.role === 'tool').map(m => String(m.content)))
      .find(text => text.includes('父写的'))
    assert.ok(childResult !== undefined, '子智能体没读到父写的文件')
    assert.deepEqual(operations.filter(op => op === 'exec'), [], `父、子的 bash 都经执行环境：${operations}`)
  } catch (error) {
    console.log(report(env))
    throw error
  } finally {
    await env.close()
  }
})

test('部署不支持（业务服务以 4409 关掉管道）：整段对话照旧走老路，工具不报错', { skip: missing() }, async () => {
  const env = await setup([
    { tool: 'bash', args: { command: 'printf "x\\n" > a.txt', description: '写' } },
    { tool: 'bash', args: { command: 'cat a.txt', description: '读' } },
    { tool: 'read', args: { file_path: 'a.txt' } },
    { text: '完成' },
  ], { available: false })
  try {
    const operations = await env.ask('跑')
    const results = lastToolResults(env.gateway)
    assert.ok(results[1].includes('x') && results[2].includes('x'), `结果：${results}`)
    assert.equal(operations.filter(op => op === 'exec').length, 2, `两次 bash 都走沙箱执行接口：${operations}`)
    assert.ok(operations.includes('read'), '读文件走沙箱接口')
  } catch (error) {
    console.log(report(env))
    throw error
  } finally {
    await env.close()
  }
})

test('跑过子智能体以后加载要注入凭据的技能：切回老路，宿主不退出', { skip: missing() }, async () => {
  const base = publishedSkill('report-sync', { body: '运行 sync.sh，它读 REPORT_API_KEY' })
  // envFallback：业务服务标出的「凭据要注入命令」（没开出网代理时填过值的技能都是）
  const skill = { ...base, entry: { ...base.entry, envFallback: true } }
  const env = await setup([
    { tool: 'bash', args: { command: 'true', description: '先用一次容器' } },
    { text: '好' },
    { tool: 'subagent', args: { description: '子任务', prompt: '写个文件' } },
    { tool: 'bash', args: { command: 'echo 子 > sub.txt', description: '子写文件' } },
    { text: '子完成' },
    { text: '父完成' },
    { tool: 'skill', args: { name: 'report-sync' } },
    { tool: 'bash', args: { command: 'cat sub.txt', description: '加载技能后跑命令' } },
    { text: '完成' },
  ], { skills: [skill] })
  try {
    await env.ask('先用一次容器')
    await env.selected()
    await env.ask('派个子任务')
    await env.ask('加载技能再跑')
    assert.ok(env.host.stderr().includes(`会话 ${SESSION} 切回老路`), '加载了要注入凭据的技能，这段对话切回老路')
    // 按命令认，不按轮次数请求：子智能体在后台跑，它结束后父会话有时在上一轮里就接着把加载技能、跑命令做完了
    const commands = env.sandbox.requests.filter(r => r.operation === 'exec').map(r => r.body?.argv?.at(-1))
    assert.ok(commands.includes('cat sub.txt'), `加载技能后的命令走沙箱执行接口：${commands}`)
    assert.ok(lastToolResults(env.gateway).at(-1).includes('子'), '老路读到子智能体写的文件')
    assert.equal((await env.host.call('GET', '/v1/sessions/' + SESSION)).status, 200, '宿主还活着')
  } catch (error) {
    console.log(report(env))
    throw error
  } finally {
    await env.close()
  }
})

test('已选中的对话重连时管道建不起来（1011）：先退回老路，后面的命令照常；宿主带上守护进程摘要', { skip: missing() }, async () => {
  const env = await setup([
    { tool: 'bash', args: { command: 'true', description: '先用一次容器' } },
    { text: '好' },
    { tool: 'bash', args: { command: 'echo 一', description: '重连被拒的这次' } },
    { tool: 'bash', args: { command: 'echo 二', description: '之后的' } },
    { text: '完成' },
  ])
  try {
    await env.ask('先用一次容器')
    await env.selected()
    // 业务服务重启（管道断了），重连时连接数满了
    env.environment.refuse = 1011
    for (const ws of env.environment.sockets) ws.close(1012)
    const operations = await env.ask('再跑两条')
    const results = lastToolResults(env.gateway).slice(-2)
    assert.ok(results[1].includes('二'), `退回老路以后的命令照常：${results[1]}`)
    assert.ok(operations.includes('exec'), `之后的命令走沙箱执行接口：${operations}`)
    assert.ok(env.host.stderr().includes(`会话 ${SESSION} 先走老路`), '日志写明先走老路')
    const lib = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-environment')))
    const digest = createHash('sha256').update(readFileSync(join(lib, 'daemon.js'))).digest('hex')
    assert.ok(env.sandbox.requests.filter(r => r.operation === 'environment').every(r => r.body.digest === digest),
      '每次连管道都带上宿主这份守护进程的摘要')
  } catch (error) {
    console.log(report(env))
    throw error
  } finally {
    await env.close()
  }
})

