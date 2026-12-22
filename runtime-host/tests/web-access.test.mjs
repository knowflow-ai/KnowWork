/**
 * 联网搜索（web-access.mjs + 官方 dsh-web、dsh-tool-web）：真实 DSH 组合 + 业务网关桩 + 业务接口桩 + 沙箱桩 + 本机一个小网站。
 * - 开了插件的会话有 web_search、web_fetch，没开的没有；
 * - 搜索回调业务服务，带这段会话的工具令牌和用户原话；
 * - 网页默认在这段对话的执行环境里读（守护进程起 node 跑官方读取代码），不经业务服务；结果文件读完就删；
 * - 设置成交给服务商时回调业务服务，不进执行环境；
 * - 业务服务的错误（中文）和官方读取的错误都交到模型手里，会话不断。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'
import { startSandboxStub } from './support/sandbox-stub.mjs'

const TOKEN = 'web-access-token-'.padEnd(40, 'w')
const SESSION = 'web-1'
const MODULES = fileURLToPath(new URL('../node_modules', import.meta.url))
const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

async function startEnv(script, { fetchMode, answer } = {}) {
  const visits = []
  const site = createServer((req, res) => {
    visits.push(req.headers['user-agent'])
    if (req.url === '/pdf') return res.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<h1>秋季发布会</h1><p>十月八日举行。</p>')
  })
  const siteUrl = await listen(site)
  const callbacks = []
  const web = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    callbacks.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) })
    const [status, body] = answer ?? [200, req.url.endsWith('/fetch')
      ? { url: 'https://example.com/a', statusCode: 200, body: { kind: 'text', content: '服务商读到的正文' }, truncated: false }
      : { sources: [{ url: 'https://example.com/a', title: '新闻一', snippet: '摘要一', publishedAt: '2026-12-01' }] }]
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  const webUrl = await listen(web)
  const gateway = await startOpenAiStub({ script: script(siteUrl) })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: SESSION } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat', KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-web-0001-aaaaaaaaaaa', KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl, KNOWWORK_WEB_BASE_URL: `${webUrl}/web`, KNOWWORK_SANDBOX_DSH_MODULES: MODULES,
  })
  const chat = () => gateway.requests.filter((r) => r.path.endsWith('/chat/completions'))
  return {
    host, chat, callbacks, visits, sandbox,
    async ask(plugins = ['web-search']) {
      const opened = await host.call('POST', '/v1/sessions', {
        sessionId: SESSION, tools: { token: TOKEN }, plugins,
        ...fetchMode === undefined ? {} : { pluginSettings: { 'web-search': { fetch: fetchMode } } },
      })
      assert.equal(opened.status, 201, JSON.stringify(opened.body))
      await host.call('POST', `/v1/sessions/${SESSION}/messages`, { text: '最近有什么发布会' })
      await collectEvents(host, SESSION, isTurnEnd, { timeoutMs: 60_000 })
      return chat().at(-1).body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    },
    async stop() {
      await host.stop()
      await Promise.all([gateway.close(), tools.close(), sandbox.close()])
      site.close()
      web.close()
    },
  }
}
const toolNames = (request) => (request.body.tools ?? []).map((tool) => tool.function?.name)
const leftovers = () => readdirSync('/tmp').filter((file) => file.startsWith('kw-web-'))

test('开了插件：搜索回调业务服务，网页在这段对话的执行环境里读', async () => {
  const before = leftovers()
  const env = await startEnv((site) => [
    { tool: 'web_search', args: { queries: ['秋季发布会'] } }, { tool: 'web_fetch', args: { url: `${site}/news` } },
    { tool: 'web_fetch', args: { url: `${site}/pdf` } }, { text: '好' },
  ])
  try {
    const [searched, page, pdf] = await env.ask()
    assert.ok(toolNames(env.chat()[0]).includes('web_search') && toolNames(env.chat()[0]).includes('web_fetch'))
    assert.match(searched, /新闻一/)
    assert.match(searched, /https:\/\/example\.com\/a/)
    assert.deepEqual(env.callbacks.map((c) => c.path), ['/web/search'], '自己抓的不经业务服务')
    assert.equal(env.callbacks[0].authorization, `Bearer ${TOKEN}`)
    assert.equal(env.callbacks[0].body.query, '秋季发布会')
    assert.match(env.callbacks[0].body.question, /最近有什么发布会/)
    assert.match(page, /秋季发布会[\s\S]*十月八日举行/)
    assert.equal(env.sandbox.requests.filter((r) => r.operation === 'environment').length, 1, '在这段对话的执行环境里读')
    assert.match(env.visits[0], /deepseek-harness/, '官方读取代码发的请求')
    assert.match(pdf, /unsupported content type/, '官方读取的错误原样交给模型')
    assert.deepEqual(leftovers(), before, '结果文件读完就删')
  } finally {
    await env.stop()
  }
})

test('交给服务商读取：回调业务服务，不进执行环境', async () => {
  const env = await startEnv((site) => [{ tool: 'web_fetch', args: { url: `${site}/news` } }, { text: '好' }], { fetchMode: 'remote' })
  try {
    const [page] = await env.ask()
    assert.match(page, /服务商读到的正文/)
    assert.deepEqual(env.callbacks.map((c) => c.path), ['/web/fetch'])
    assert.equal(env.visits.length, 0)
    assert.equal(env.sandbox.requests.length, 0, '只读网页不起容器')
  } finally {
    await env.stop()
  }
})

test('业务服务回的错误说明交给模型，这一轮照常结束', async () => {
  const message = 'DeepSeek 账户余额不足，请空间管理员充值后再用'
  const env = await startEnv(() => [{ tool: 'web_search', args: { queries: ['x'] } }, { text: '搜不了' }],
    { answer: [424, { error: { code: 'quota', message } }] })
  try {
    const [failed] = await env.ask()
    assert.ok(failed.includes(message), failed)
  } finally {
    await env.stop()
  }
})

test('没开插件的会话没有这两个工具', async () => {
  const env = await startEnv(() => [{ text: '好' }])
  try {
    await env.ask([])
    const names = toolNames(env.chat()[0])
    assert.ok(!names.includes('web_search') && !names.includes('web_fetch'), names.join('、'))
  } finally {
    await env.stop()
  }
})
