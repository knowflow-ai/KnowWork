/**
 * 插件界面的宿主这一半：界面调插件操作（POST /v1/sessions/<会话>/plugin-tools，plugin-tools.mjs）与只给界面的工具
 * （plugin-app-only.mjs），这里是配置档里装的插件（全局工具）；共享宿主按会话装的空间插件见 shared-uploads.test.mjs。
 * - 清单里只给界面的工具：模型看不到，硬调也被挡；界面经宿主接口照常执行；
 * - 宿主接口用官方执行器单独执行：返回 MCP 的 CallToolResult（文字块、isError、structuredContent），参数照官方校验；
 * - 插件没在这里运行、工具没登记的，说清楚。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startHost, collectEvents, isTurnEnd, freshDshHome } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'

const NAME = '@kw-test/desk'
const SESSION_TOKEN = 'tools-token-plugin-ui-'.padEnd(40, 'u')

function pluginDir() {
  const dir = join(mkdtempSync(join(tmpdir(), 'kw-plugin-ui-')), 'package')
  mkdirSync(join(dir, 'ui'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    // 写了 exports、没导出 ./package.json（常见写法，实验里的审查台就是这样）：读清单不能靠按包名解析 package.json
    name: NAME, version: '1.0.0', type: 'module', main: 'index.mjs', exports: { '.': './index.mjs' },
    peerDependencies: { '@deepseek-ai/dsh-tools': '*' }, dsh: { bundle: { patch: './cordis.patch.yml' } },
    knowwork: { tools: ['desk_add', 'desk_confirm'], appOnlyTools: ['desk_confirm'],
      ui: [{ id: 'desk', title: '审查台', placement: 'panel', file: 'ui/desk.html', tools: [] }] },
  }))
  writeFileSync(join(dir, 'ui', 'desk.html'), '<!doctype html><title>desk</title>')
  writeFileSync(join(dir, 'cordis.patch.yml'), `- insert:\n    - id: '${NAME}:main'\n      name: '${NAME}'\n`)
  writeFileSync(join(dir, 'index.mjs'), `import { defineTool } from '@deepseek-ai/dsh-tools'
export const name = 'desk'
export const inject = ['tools']
const json = { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }
export function apply(ctx) {
  ctx.tools.register(defineTool({ name: 'desk_add', description: 'Add an item (test).', output: json,
    parameters: { title: { type: 'string', required: true, description: 'title' } },
    async execute(args) { return { added: args.title } } }))
  ctx.tools.register(defineTool({ name: 'desk_confirm', description: 'User confirms an item (test).', output: json,
    parameters: { id: { type: 'string', required: true, description: 'id' } },
    async execute(args) { return { confirmed: args.id } } }))
}
`)
  return dir
}

function homeWith(dir) {
  const home = freshDshHome()
  const profile = join(home, 'profiles', 'knowwork-host')
  mkdirSync(join(profile, 'node_modules', '@kw-test'), { recursive: true })
  symlinkSync(dir, join(profile, 'node_modules', '@kw-test', 'desk'))
  const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
  manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles, NAME]
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest, null, 2))
  return home
}

const toolNames = request => (request.body.tools ?? []).map(tool => tool.function?.name)

test('只给界面的工具：模型看不到、硬调被挡；界面经宿主接口照常执行', async () => {
  // 模型桩：先硬调只给界面的工具（模型其实看不到它，扮演被注入的指令），再正常回答
  const gateway = await startOpenAiStub({
    pick: body => (body.messages ?? []).some(m => m.role === 'tool') ? { text: '好了' } : { tool: 'desk_confirm', args: { id: 'c1' } },
  })
  const tools = await startToolsStub({ toolsByToken: { [SESSION_TOKEN]: [] } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: 'gw-token-plugin-ui-aaaaaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
  }, { home: homeWith(pluginDir()) })
  try {
    assert.equal((await host.call('POST', '/v1/sessions', { sessionId: 'ui-1', tools: { token: SESSION_TOKEN } })).status, 201)
    await host.call('POST', '/v1/sessions/ui-1/messages', { text: '确认一下' })
    const frames = await collectEvents(host, 'ui-1', isTurnEnd, { timeoutMs: 60_000 })
    const requests = gateway.requests.filter(r => r.path.endsWith('/chat/completions'))
    assert.ok(requests.every(r => toolNames(r).includes('desk_add')), '普通的工具模型看得到')
    assert.ok(requests.every(r => !toolNames(r).includes('desk_confirm')), '只给界面的工具模型看不到')
    const result = frames.filter(f => f.kind === 'session/event' && f.data?.type === 'tool/result').map(f => f.data.data.message)[0]
    assert.equal(result?.isError, true)
    assert.match(JSON.stringify(result.content), /desk_confirm|只能由用户/, '硬调也被挡下')

    const call = body => host.call('POST', '/v1/sessions/ui-1/plugin-tools', body)
    const confirmed = await call({ plugin: NAME, tool: 'desk_confirm', arguments: { id: 'c1' } })
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
    assert.deepEqual(confirmed.body, { content: [{ type: 'text', text: '{"confirmed":"c1"}' }], isError: false,
      structuredContent: { confirmed: 'c1' } })

    const invalid = await call({ plugin: NAME, tool: 'desk_add', arguments: {} })
    assert.equal(invalid.status, 200)
    assert.equal(invalid.body.isError, true, '参数照官方校验，失败是工具结果')
    assert.equal((await call({ plugin: '@kw-test/other', tool: 'desk_confirm' })).status, 404, '借别的插件的名义调不到')
    const unknown = await call({ plugin: NAME, tool: 'bash_missing' })
    assert.equal(unknown.status, 404)
    assert.equal((await call({ plugin: NAME, tool: 'desk_add', arguments: [1] })).status, 400)
  } finally {
    await host.stop()
    await gateway.close()
    await tools.close()
  }
})
