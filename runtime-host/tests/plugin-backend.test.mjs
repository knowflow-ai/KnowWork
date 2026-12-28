/**
 * 插件的后端（plugin-backend.mjs，方案 tech-design-plugin-redesign §5.3）：真实 DSH 组合 + 取包接口桩 + 按人存的插件数据桩。
 * - 没有任何对话，页面就能调后端；数据按人分开，令牌是这次请求带来的，并算作界面发起；
 * - 并发调用不串人；智能体的工具调的是同一个后端，用会话的令牌；
 * - 同名插件的两个版本并存；没标 Remote 的方法、没有后端的插件、起不来的后端都说清楚；方法抛的错原样交给页面。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHost, collectEvents, isTurnEndAfter } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'
import { deskPlugin, ledgerPlugin, startPackagesStub } from './support/packages-stub.mjs'

const OVERLAY = join(dirname(fileURLToPath(import.meta.url)), 'overlays', 'shared-uploads.yml')
const TOKEN = 'plugin-backend-session-'.padEnd(40, 's')

/** 插件数据接口的桩：按令牌分开存，和业务服务按「空间 + 人」分开一样 */
async function startDataStub() {
  const stores = new Map()
  const calls = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const op = req.url.split('/').pop()
    const token = req.headers.authorization.replace('Bearer ', '')
    calls.push({ op, token, plugin: body.plugin, ui: req.headers['x-knowwork-ui'] === '1' })
    await new Promise(resolve => setTimeout(resolve, Math.random() * 10))
    const store = stores.get(token) ?? new Map()
    stores.set(token, store)
    if (op === 'set') store.set(body.key, body.value)
    const entries = [...store].map(([key, value]) => ({ key, value }))
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(op === 'list' ? { entries, next: null } : {}))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise(done => server.close(done)) }
}

async function boot(plugins) {
  let hostToken = ''
  const stub = await startPackagesStub({
    packages: new Map(plugins.map(plugin => [plugin.digest, plugin.archive])), getToken: () => hostToken,
  })
  const data = await startDataStub()
  const gateway = await startOpenAiStub({ pick: body => (body.messages.at(-1)?.role === 'tool'
    ? { text: '好了' } : { tool: 'desk_list', args: {} }) })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: 'gw-token-backend-0001-aaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl, KNOWWORK_PLUGIN_PACKAGES_BASE_URL: stub.baseUrl,
    KNOWWORK_PLUGIN_DATA_BASE_URL: data.baseUrl,
  }, { patches: [OVERLAY] })
  hostToken = host.token
  const call = (plugin, user, method, args = [], name = 'kw-demo-desk') => host.call('POST', '/v1/plugin-remote', {
    plugin: { name, digest: plugin.digest }, method, args, owner: { workspaceId: 'ws_1', userId: user }, token: `page-${user}`,
  })
  const close = async () => { await host.stop(); await stub.close(); await data.close(); gateway.close?.(); tools.close?.() }
  return { host, stub, data, call, close }
}

test('没有对话也能调后端：数据按人分开、并发不串人；只放行标了 Remote 的方法，方法抛的错交给页面', async () => {
  const desk = deskPlugin('1.0.0')
  const plain = ledgerPlugin('1.0.0')
  const w = await boot([desk, plain])
  try {
    const added = await w.call(desk, 'u1', 'add', ['1', '甲的待办'])
    assert.equal(added.status, 200, JSON.stringify(added.body) + w.host.stderr().slice(-1500))
    assert.deepEqual(added.body, { value: { version: '1.0.0', todos: ['甲的待办'] } })
    assert.deepEqual((await w.call(desk, 'u2', 'list')).body.value.todos, [])
    assert.ok(w.data.calls.every(item => item.ui && item.plugin === 'kw-demo-desk'), '算界面发起，按真包名存')

    const users = Array.from({ length: 30 }, (_, index) => `p${index}`)
    const results = await Promise.all(users.map(user => w.call(desk, user, 'add', ['1', user])))
    assert.deepEqual(results.map(result => result.body.value.todos), users.map(user => [user]))

    assert.deepEqual((await w.call(desk, 'u1', 'fail')).body, { error: '这条已经处理过了' })
    assert.deepEqual((await w.call(desk, 'u1', 'odd')).body, { error: 'odd 的结果不能转成 JSON' })
    for (const method of ['secret', 'constructor', 'nope']) {
      const refused = await w.call(desk, 'u1', method)
      assert.equal(refused.status, 404)
      assert.equal(refused.body.error.code, 'method_unavailable')
    }
    const none = await w.call(plain, 'u1', 'list', [], 'kw-demo-ledger')
    assert.equal(none.body.error.code, 'backend_unavailable')
    const bad = await w.host.call('POST', '/v1/plugin-remote', { plugin: { name: 'kw-demo-desk', digest: '../../x' }, method: 'list' })
    assert.equal(bad.status, 400, '摘要会拼进目录，写法不对的不收')
  } finally {
    await w.close()
  }
})

test('智能体的工具和页面用同一个后端；同名插件两个版本并存；没人用了后端撤掉，再用重新装', async () => {
  const v1 = deskPlugin('1.0.0')
  const v2 = deskPlugin('2.0.0')
  const w = await boot([v1, v2])
  try {
    assert.equal((await w.call(v2, 'u1', 'list')).body.value.version, '2.0.0')
    const opened = await w.host.call('POST', '/v1/sessions', {
      sessionId: 'desk-1', tools: { token: TOKEN }, owner: { workspaceId: 'ws_1', userId: 'u1' }, uploads: [{ name: 'kw-demo-desk', digest: v1.digest }],
    })
    assert.ok(opened.status < 300, JSON.stringify(opened.body) + w.host.stderr().slice(-1500))
    await w.host.call('POST', '/v1/sessions/desk-1/messages', { text: '看看待办' })
    const frames = await collectEvents(w.host, 'desk-1', isTurnEndAfter('看看待办'), { timeoutMs: 60_000 })
    const result = frames.find(frame => frame.data?.type === 'tool/result')
    assert.match(JSON.stringify(result), /1\.0\.0/, JSON.stringify(result))
    assert.deepEqual(w.data.calls.at(-1), { op: 'list', token: TOKEN, plugin: 'kw-demo-desk', ui: false })

    await new Promise(resolve => setTimeout(resolve, 1000))
    assert.equal((await w.call(v1, 'u1', 'list')).body.value.version, '1.0.0', '对话在用的那一版没有被收掉')
    assert.equal((await w.call(v2, 'u1', 'list')).body.value.version, '2.0.0')
    const fetched = digest => w.stub.requests.filter(request => request.path.endsWith(digest)).length
    assert.equal(fetched(v1.digest), 1)
    assert.ok(fetched(v2.digest) > 1, '没人用的那一版收掉过，再用时重新取包')
  } finally {
    await w.close()
  }
})

test('后端起不来：说清原因，别的插件照常', async () => {
  const broken = deskPlugin('1.0.0', { name: 'kw-demo-broken', broken: true })
  const desk = deskPlugin('1.0.0')
  const w = await boot([broken, desk])
  try {
    const failed = await w.call(broken, 'u1', 'list', [], 'kw-demo-broken')
    assert.equal(failed.status, 503)
    assert.match(failed.body.error.message, /缺少配置/)
    assert.equal((await w.call(desk, 'u1', 'list')).status, 200)
  } finally {
    await w.close()
  }
})
