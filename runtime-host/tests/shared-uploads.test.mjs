/**
 * 共享宿主运行中装空间插件（uploaded-plugins.mjs，方案 tech-design-shared-host-plugins §3.1）：真实 DSH 组合 + 模型网关桩
 * + 业务服务的取包接口桩。
 * - 合同里带了 uploads 的会话：宿主按摘要取包、核对、解开、链进配置档并让官方重算解析表，和预置插件一起装进这段会话的预设；
 *   模型看得到、调得到它的工具；同一个宿主里别的会话没有；
 * - 同一个插件的新版本（新摘要）和旧版本并存：旧会话照旧，新会话用新的；旧会话按新合同重开（升级后下一句）就换成新的；
 * - 取到的包和摘要对不上：会话开不了，说清是哪个插件；
 * - 没有会话在用的旧版本：撤销预设、去掉链接（官方重算解析表），正在用的不动。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHost, collectEvents, isTurnEndAfter } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { bizTool, startToolsStub } from './support/tools-stub.mjs'
import { ledgerPlugin, startPackagesStub } from './support/packages-stub.mjs'

const OVERLAY = join(dirname(fileURLToPath(import.meta.url)), 'overlays', 'shared-uploads.yml')
const TOKEN = 'shared-uploads-token-'.padEnd(40, 'u')
const names = body => (body.tools ?? []).map(tool => tool.function?.name)

async function boot() {
  const v1 = ledgerPlugin('1.0.0')
  const v2 = ledgerPlugin('2.0.0', { extraTool: 'ledger_v2_only' })
  const forged = ledgerPlugin('6.6.6')
  let hostToken = ''
  const packages = new Map([[v1.digest, v1.archive], [v2.digest, v2.archive], ['f'.repeat(64), forged.archive]])
  const stub = await startPackagesStub({ packages, getToken: () => hostToken })
  const gateway = await startOpenAiStub({ pick: body => {
    const last = body.messages.at(-1)
    if (names(body).includes('ledger_echo') && last?.role !== 'tool') return { tool: 'ledger_echo', args: { text: 'hi' } }
    return { text: '好了' }
  } })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: 'gw-token-uploads-0001-aaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl, KNOWWORK_PLUGIN_PACKAGES_BASE_URL: stub.baseUrl,
  }, { patches: [OVERLAY] })
  hostToken = host.token
  const open = (sessionId, uploads, extra = {}) =>
    host.call('POST', '/v1/sessions', { sessionId, tools: { token: TOKEN }, ...uploads ? { uploads } : {}, ...extra })
  const turn = async (id, text) => {
    const sent = await host.call('POST', `/v1/sessions/${id}/messages`, { text })
    assert.equal(sent.status, 202, JSON.stringify(sent.body))
    const frames = await collectEvents(host, id, isTurnEndAfter(text), { timeoutMs: 60_000 })
    return JSON.stringify(frames.slice(frames.findIndex(frame => JSON.stringify(frame).includes(text))))
  }
  const ref = (pkg, name = 'kw-demo-ledger') => ({ name, digest: pkg.digest })
  const linked = digest => existsSync(join(host.home, 'profiles', 'knowwork-host', 'node_modules', '@kw-plugins', digest))
  const close = async () => { await host.stop(); await stub.close(); gateway.close?.(); tools.close?.() }
  return { host, stub, gateway, v1, v2, open, turn, ref, linked, close }
}

test('带了 uploads 的会话才有这个空间插件；新旧版本并存；重开换成新版本；没人用的旧版本收掉', async () => {
  const w = await boot()
  try {
    const first = await w.open('u-old', [w.ref(w.v1)])
    assert.ok(first.status < 300, JSON.stringify(first.body) + w.host.stderr().slice(-1500))
    assert.match(await w.turn('u-old', '旧版本'), /1\.0\.0: hi/)
    assert.ok(w.stub.requests.every(request => request.authorization === `Bearer ${w.host.token}`), '取包带宿主令牌')
    assert.ok((await w.open('u-plain')).status < 300)
    assert.doesNotMatch(await w.turn('u-plain', '普通会话'), /: hi/, '没带的会话没有这个插件')

    assert.ok((await w.open('u-new', [w.ref(w.v2)])).status < 300)
    const newer = await w.turn('u-new', '新版本')
    assert.match(newer, /2\.0\.0: hi/)
    assert.match(await w.turn('u-old', '旧会话再说一句'), /1\.0\.0: hi/, '进行中的旧会话照旧')
    const offered = w.gateway.requests.filter(r => r.path.endsWith('/chat/completions')).map(r => names(r.body))
    assert.ok(offered.some(list => list.includes('ledger_v2_only')))

    // 升级后下一句：业务服务按新合同重开（释放再恢复），换成新版本
    assert.equal((await w.host.call('DELETE', '/v1/sessions/u-old')).status, 200)
    const reopened = await w.open('u-old', [w.ref(w.v2)], { resume: true, policy: {} })
    assert.ok(reopened.status < 300, JSON.stringify(reopened.body))
    assert.match(await w.turn('u-old', '升级以后'), /2\.0\.0: hi/)

    // 没有会话在用 v1 了：收掉它的链接；v2 正在用，留着
    for (let i = 0; i < 40 && w.linked(w.v1.digest); i++) await new Promise(r => setTimeout(r, 250))
    assert.equal(w.linked(w.v1.digest), false, '没人用的旧版本链接去掉了')
    assert.equal(w.linked(w.v2.digest), true)
    assert.match(await w.turn('u-new', '收掉旧版本以后'), /2\.0\.0: hi/)
  } finally {
    await w.close()
  }
})

test('插件工具里用这段对话的能力：带调它的智能体调业务工具（这个人的令牌）、派子智能体、它调交结果的工具交回（参数不合格当场重交，别的智能体调不了）', async () => {
  const pkg = ledgerPlugin('3.0.0', { agentTool: true })
  let hostToken = ''
  const stub = await startPackagesStub({ packages: new Map([[pkg.digest, pkg.archive]]), getToken: () => hostToken })
  const gateway = await startOpenAiStub({ pick: body => {
    const asks = JSON.stringify(body.messages).includes('CHECK 发票')
    // 子智能体：先交一份不合格的（宿主拒、同一轮改），再交合格的，然后结束
    if (asks && names(body).includes('ledger_submit')) {
      const submitted = body.messages.filter(message => message.role === 'tool').length
      if (submitted < 2) return { tool: 'ledger_submit', args: submitted === 0 ? { ok: '是' } : { ok: true } }
    }
    const inChat = JSON.stringify(body.messages).includes('对话里核对')
    if (inChat && names(body).includes('ledger_check') && body.messages.at(-1)?.role !== 'tool') {
      return { tool: 'ledger_check', args: { text: '发票' } }
    }
    return { text: '好了' }
  } })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [bizTool('kw_kb')] } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: 'gw-token-uploads-0001-aaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl, KNOWWORK_PLUGIN_PACKAGES_BASE_URL: stub.baseUrl,
  }, { patches: [OVERLAY] })
  hostToken = host.token
  try {
    const opened = await host.call('POST', '/v1/sessions', {
      sessionId: 'agent-1', tools: { token: TOKEN }, uploads: [{ name: 'kw-demo-ledger', digest: pkg.digest }],
    })
    assert.ok(opened.status < 300, JSON.stringify(opened.body) + host.stderr().slice(-1500))
    const sent = await host.call('POST', '/v1/sessions/agent-1/messages', { text: '对话里核对' })
    assert.equal(sent.status, 202, JSON.stringify(sent.body))
    const frames = JSON.stringify(await collectEvents(host, 'agent-1', isTurnEndAfter('对话里核对'), { timeoutMs: 60_000 }))
    assert.match(frames, /\\"verdict\\":\{\\"ok\\":true\}/, frames.slice(-1500))
    assert.match(frames, /kw_kb 结果/)
    const kb = tools.executions().filter(call => call.body.toolName === 'kw_kb')
    assert.equal(kb.length, 1, '业务工具经工具桥回调了业务服务')
    assert.equal(kb[0].token, TOKEN, '用这段会话的工具令牌，权限是这个人的')
  } finally {
    await host.stop(); await stub.close(); gateway.close?.(); tools.close?.()
  }
})

test('取到的包和摘要对不上、或业务服务里没有：会话开不了，说清是哪个插件', async () => {
  const w = await boot()
  try {
    const forged = await w.open('u-forged', [{ name: 'kw-demo-ledger', digest: 'f'.repeat(64) }])
    assert.equal(forged.status, 400)
    assert.match(forged.body.error.message, /kw-demo-ledger/)
    const missing = await w.open('u-missing', [{ name: 'kw-gone', digest: 'e'.repeat(64) }])
    assert.equal(missing.status, 400)
    assert.match(missing.body.error.message, /kw-gone/)
    const bad = await w.open('u-bad', [{ name: 'Bad Name', digest: 'e'.repeat(64) }])
    assert.equal(bad.status, 400)
    assert.ok((await w.open('u-after', [w.ref(w.v1)])).status < 300, '坏的那份不影响别的')
  } finally {
    await w.close()
  }
})

test('包里补丁的插入行：包名（含子路径）换成按摘要的名字，最外层条目编号加摘要前缀；停用、改别的行、插入别的模块都不要', async () => {
  const { rowsOf, packagesBaseUrl } = await import('../plugins/dsh-host/src/uploaded-plugins.mjs')
  const digest = 'd'.repeat(64)
  const patches = [
    { insert: [
      { id: 'main', name: 'kw-desk' },
      { name: 'kw-desk/sub', config: { a: 1 } },
      { id: 'group', name: 'cordis:group', group: true, config: [
        { id: 'inner', name: 'kw-desk/inner' }, { id: 'shell', name: '@deepseek-ai/dsh-bash-local' }] },
      // 本机跑命令、自带 MCP 连接、别的上传插件的：会让用这个插件的会话绕开会话沙箱和业务服务
      { id: 'official', name: '@deepseek-ai/dsh-bash-local' },
      { id: 'mcp', name: '@deepseek-ai/dsh-mcp-client', config: { servers: {} } },
      { id: 'other', name: `@kw-plugins/${'e'.repeat(64)}` },
      { id: 'lookalike', name: 'kw-desk-evil' },
      { id: 'only-foreign', name: 'cordis:group', group: true, config: [{ name: '@deepseek-ai/dsh-fs-local' }] },
    ] },
    { id: 'tool-bash', disabled: true },
  ]
  const manifest = { name: 'kw-desk', dsh: { bundle: { patch: './cordis.patch.yml' } } }
  const { rows, skipped } = rowsOf('/pkg', digest, manifest, () => patches)
  assert.deepEqual(rows.map(row => [row.id, row.name]), [
    [`kw-up-dddddddddddd-main`, `@kw-plugins/${digest}`],
    [`kw-up-dddddddddddd-1`, `@kw-plugins/${digest}/sub`],
    [`kw-up-dddddddddddd-group`, 'cordis:group'],
  ])
  assert.deepEqual(rows[2].config, [{ id: 'inner', name: `@kw-plugins/${digest}/inner` }], '分组只留本包的行')
  assert.deepEqual(skipped, ['@deepseek-ai/dsh-bash-local', '@deepseek-ai/dsh-bash-local', '@deepseek-ai/dsh-mcp-client',
    `@kw-plugins/${'e'.repeat(64)}`, 'kw-desk-evil', '@deepseek-ai/dsh-fs-local', 'tool-bash'])
  assert.equal(packagesBaseUrl({ KNOWWORK_TOOLS_BASE_URL: 'http://server:8001/internal/extensions/tools' }),
    'http://server:8001/internal/extensions/plugin-packages')
})
