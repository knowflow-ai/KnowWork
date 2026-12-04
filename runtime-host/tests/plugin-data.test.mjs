/**
 * 插件数据服务（plugin-data.mjs）：上传的插件用 ctx.pluginData 存取，数据经业务服务存（这里用替身）。
 * - 插件名由宿主从调用方插件的配置条目认出来（包名），不是插件自报；
 * - 共享宿主里按调用人：带这次调用所在会话的工具令牌（业务服务按令牌里的空间和人存）；会话不知道归谁时报清楚，不悄悄失败；
 * - 列的时候一页页取完。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { startHost, collectEvents, isTurnEnd, freshDshHome } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'

const NAME = '@kw-test/notes'
const SESSION_TOKEN = 'tools-token-plugin-data-'.padEnd(40, 't')

/** 上传插件形态的测试包：一个工具，依次存、取、列插件数据 */
function pluginDir() {
  const dir = join(mkdtempSync(join(tmpdir(), 'kw-plugin-data-')), 'package')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: NAME, version: '1.0.0', type: 'module', main: 'index.mjs',
    peerDependencies: { '@deepseek-ai/dsh-tools': '*' }, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(dir, 'cordis.patch.yml'), `- insert:\n    - id: '${NAME}:main'\n      name: '${NAME}'\n`)
  writeFileSync(join(dir, 'index.mjs'), `import { defineTool } from '@deepseek-ai/dsh-tools'
export const name = 'notes'
export const inject = ['tools', 'pluginData']
export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'notes_roundtrip',
    description: 'Store, read back and list a note (test plugin).',
    parameters: {},
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute() {
      await ctx.pluginData.set('note:1', { text: '周五交报告' })
      await ctx.pluginData.set('note:2', { text: '下周一开会' })
      return { got: await ctx.pluginData.get('note:1'), missing: await ctx.pluginData.get('note:9') ?? null,
        listed: (await ctx.pluginData.list('note:')).map(entry => entry.key), deleted: await ctx.pluginData.delete('note:2') }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'notes_table',
    description: 'Use the declared table, SQL and tier (test plugin).',
    parameters: {},
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute() {
      const items = ctx.pluginData.table('items')
      const made = await items.insert({ title: 'a' })
      return { made: made._id, got: (await items.get(made._id))?.title, listed: (await items.query({ where: { title: 'a' } })).records.length,
        updated: (await items.update(made._id, { title: 'b' }, { revision: 1 })).title, history: (await items.history(made._id)).length,
        deleted: await items.delete(made._id), sql: (await ctx.pluginData.sql('SELECT ?', [1])).rows, me: (await ctx.pluginData.me()).tier }
    },
  }))
}
`)
  return dir
}

/** 业务服务插件数据接口的替身：内存里按插件存，记下每个请求的插件名与令牌；列的时候一页一条，逼宿主翻页 */
async function startDataStub() {
  const store = new Map()
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const op = req.url.replace(/^.*\/plugin-data\//, '')
    requests.push({ op, plugin: body.plugin, auth: req.headers.authorization, ui: req.headers['x-knowwork-ui'], body })
    const reply = payload => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
    const record = { _id: 'rec_1', _owner: 'u1', _revision: 1, title: 'a' }
    const tables = { 'records/insert': record, 'records/get': { found: true, record }, 'records/query': { records: [record], next: null },
      'records/update': { ...record, title: 'b', _revision: 2 }, 'records/history': { history: [{ op: 'insert' }, { op: 'update' }] },
      'records/delete': { deleted: true }, sql: { columns: ['?'], rows: [[1]], truncated: false }, me: { userId: 'u1', tier: 'edit' } }
    if (op in tables) return reply(tables[op])
    const id = key => `${body.plugin}\u0000${key}`
    if (op === 'set') { store.set(id(body.key), body.value); return reply({ saved: true }) }
    if (op === 'get') return reply(store.has(id(body.key)) ? { found: true, value: store.get(id(body.key)) } : { found: false, value: null })
    if (op === 'delete') return reply({ deleted: store.delete(id(body.key)) })
    const keys = [...store.keys()].filter(k => k.startsWith(id(body.prefix))).map(k => k.split('\u0000')[1]).sort()
      .filter(k => body.after === undefined || k > body.after)
    return reply({ entries: keys.slice(0, 1).map(key => ({ key, value: store.get(id(key)) })), next: keys.length > 1 ? keys[0] : null })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { baseUrl: `http://127.0.0.1:${server.address().port}/internal/extensions/plugin-data`, requests,
    close: () => new Promise(resolve => server.close(resolve)) }
}

function homeWith(dir) {
  const home = freshDshHome()
  const profile = join(home, 'profiles', 'knowwork-host')
  mkdirSync(join(profile, 'node_modules', '@kw-test'), { recursive: true })
  symlinkSync(dir, join(profile, 'node_modules', '@kw-test', 'notes'))
  const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
  manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles, NAME]
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest, null, 2))
  return home
}

async function boot(tool = 'notes_roundtrip') {
  const gateway = await startOpenAiStub({
    pick: body => (body.messages ?? []).some(m => m.role === 'tool') ? { text: '好了' } : { tool, args: {} },
  })
  const tools = await startToolsStub({ toolsByToken: { [SESSION_TOKEN]: [] } })
  const data = await startDataStub()
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: 'gw-token-plugin-data-aaaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl, KNOWWORK_PLUGIN_DATA_BASE_URL: data.baseUrl,
  }, { home: homeWith(pluginDir()) })
  return { host, data, stop: async () => { await host.stop(); await gateway.close(); await tools.close(); await data.close() } }
}

async function roundtrip(host, sessionId, owner) {
  const opened = await host.call('POST', '/v1/sessions', { sessionId, tools: { token: SESSION_TOKEN }, ...owner ? { owner } : {} })
  assert.equal(opened.status, 201)
  assert.equal((await host.call('POST', `/v1/sessions/${sessionId}/messages`, { text: '记一下' })).status, 202)
  const frames = await collectEvents(host, sessionId, isTurnEnd, { timeoutMs: 60_000 })
  const result = frames.filter(f => f.kind === 'session/event' && f.data?.type === 'tool/result').map(f => f.data.data.message)[0]
  return { isError: Boolean(result?.isError), text: result?.content?.[0]?.text ?? '' }
}

test('插件经 ctx.pluginData 存取：插件名按配置条目认，带这段会话的工具令牌，列的时候翻页', async () => {
  const env = await boot()
  try {
    const before = await roundtrip(env.host, 'pd-1')
    assert.ok(before.isError && /认不出是谁/.test(before.text), `会话不知道归谁时说清楚：${before.text}`)
    assert.deepEqual(env.data.requests, [], '认不出人不发请求')

    const after = await roundtrip(env.host, 'pd-2', { workspaceId: 'ws1', userId: 'u1' })
    assert.equal(after.isError, false, after.text)
    assert.deepEqual(JSON.parse(after.text), { got: { text: '周五交报告' }, missing: null, listed: ['note:1', 'note:2'], deleted: true })
    assert.ok(env.data.requests.length >= 6)
    for (const request of env.data.requests) {
      assert.equal(request.plugin, NAME, '插件名是宿主从配置条目认出的包名')
      assert.equal(request.auth, `Bearer ${SESSION_TOKEN}`, '用的是这段会话的工具令牌')
    }
    assert.equal(env.data.requests.filter(r => r.op === 'list').length, 2, '一页一条，翻了两页')
  } finally {
    await env.stop()
  }
})

test('数据表、SQL、档位：同一套令牌发到业务服务；界面发起的带 x-knowwork-ui，模型发起的不带', async () => {
  const env = await boot('notes_table')
  try {
    const byModel = await roundtrip(env.host, 'pd-t1', { workspaceId: 'ws1', userId: 'u1' })
    assert.equal(byModel.isError, false, byModel.text)
    assert.deepEqual(JSON.parse(byModel.text), { made: 'rec_1', got: 'a', listed: 1, updated: 'b', history: 2, deleted: true,
      sql: [[1]], me: 'edit' })
    assert.deepEqual(env.data.requests.map(r => r.op), ['records/insert', 'records/get', 'records/query', 'records/update',
      'records/history', 'records/delete', 'sql', 'me'])
    for (const request of env.data.requests) {
      assert.equal(request.plugin, NAME)
      assert.equal(request.auth, `Bearer ${SESSION_TOKEN}`)
      assert.equal(request.ui, undefined, '模型发起的不带界面标记')
    }
    assert.deepEqual(env.data.requests.find(r => r.op === 'records/update').body,
      { plugin: NAME, table: 'items', id: 'rec_1', values: { title: 'b' }, revision: 1 })

    env.data.requests.length = 0
    const ui = await env.host.call('POST', '/v1/sessions/pd-t1/plugin-tools', { plugin: NAME, tool: 'notes_table', arguments: {} })
    assert.equal(ui.status, 200, JSON.stringify(ui.body))
    assert.ok(env.data.requests.length === 8 && env.data.requests.every(r => r.ui === '1'), '界面发起的带标记')
  } finally {
    await env.stop()
  }
})

test('桌面端本机宿主：按插件包名取令牌（插件从哪个空间同步来就用那个空间的），不按调用者', async () => {
  const { default: PluginData, setPluginDataTokens } = await import('../plugins/dsh-host/src/plugin-data.mjs')
  const seen = []
  const fake = name => ({
    ctx: { fiber: { entry: { options: { name } } } },
    baseUrl: 'http://kw.test/api/extensions/plugin-data',
    fetch: async (url, init) => {
      seen.push([url, init.headers.authorization, JSON.parse(init.body).plugin])
      return new Response(JSON.stringify({ found: true, value: 1 }), { status: 200 })
    },
  })
  setPluginDataTokens(async plugin => `t-${plugin}`)
  try {
    await PluginData.prototype.call.call(fake('@kw-demo/desk/sub'), 'get', { key: 'k' })
    await PluginData.prototype.call.call(fake('notes'), 'get', { key: 'k' })
  } finally {
    setPluginDataTokens(undefined)
  }
  assert.deepEqual(seen, [
    ['http://kw.test/api/extensions/plugin-data/get', 'Bearer t-@kw-demo/desk', '@kw-demo/desk'],
    ['http://kw.test/api/extensions/plugin-data/get', 'Bearer t-notes', 'notes'],
  ])
})

test('共享宿主按会话装的空间插件：配置条目里是按摘要的别名，插件数据按真包名认；认不出的别名不放行', async () => {
  const { callerPackage } = await import('../plugins/dsh-host/src/plugin-data.mjs')
  const { forgetAlias, rememberAlias } = await import('../plugins/dsh-host/src/upload-aliases.mjs')
  const digest = 'a'.repeat(64)
  const ctxOf = name => ({ fiber: { entry: { options: { name } } } })
  rememberAlias(digest, 'kw-expense')
  try {
    assert.equal(callerPackage(ctxOf(`@kw-plugins/${digest}`)), 'kw-expense')
    assert.equal(callerPackage(ctxOf(`@kw-plugins/${digest}/sub`)), 'kw-expense')
    assert.equal(callerPackage(ctxOf(`@kw-plugins/${'b'.repeat(64)}`)), undefined)
    assert.equal(callerPackage(ctxOf('@kw-test/notes')), '@kw-test/notes')
  } finally {
    forgetAlias(digest)
  }
  assert.equal(callerPackage(ctxOf(`@kw-plugins/${digest}`)), undefined, '回收以后不认')
})
