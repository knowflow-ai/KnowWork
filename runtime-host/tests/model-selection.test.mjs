/**
 * 按对话选模型：业务服务推可选的对话模型清单（PUT /v1/models），宿主在运行时换官方 pi-ai 路由的 models；
 * 发消息带 model 时按官方会话级选择换模型，之后的消息不带也照旧；宿主没收到过的模型直接拒。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { auxiliaryModelOf, withModels, modelListOf } from '../plugins/dsh-host/src/model-catalog.mjs'

const TOKEN = 'gw-token-model-select-aaaaaaaa'
const chatRequests = gateway => gateway.requests.filter(r => r.path.endsWith('/chat/completions'))

test('推来的清单换掉路由的模型（保留配置档里默认那条，它的 id 还是没求值的表达式），按能不能看图声明输入', () => {
  const expr = { __jsExpr: "process.env.KNOWWORK_MODEL ?? 'default'" }
  const current = { providers: { gw: { api: 'openai-completions', models: [
    { id: expr, name: '默认', input: ['text', 'image'] },
    { id: 'old', name: '旧的' },
  ] } }, other: 1 }
  const next = withModels(current, 'gw', 'default',
    modelListOf([{ id: 'pro', name: 'Pro', contextWindow: 64000, vision: false }, { id: 'eye', name: '看图', vision: true }]),
    131072)
  assert.deepEqual(next.providers.gw.models, [
    { id: expr, name: '默认', input: ['text', 'image'] },
    { id: 'pro', name: 'Pro', contextWindow: 64000, input: ['text'] },
    { id: 'eye', name: '看图', contextWindow: 131072, input: ['text', 'image'] },
  ])
  assert.equal(next.other, 1)
  assert.equal(current.providers.gw.models.length, 2, '不改原对象')
  for (const bad of [[{ id: 'a b', name: 'x' }], [{ id: 'a', name: '' }], [{ id: 'a', name: 'x' }, { id: 'a', name: 'y' }], 'x']) {
    assert.throws(() => modelListOf(bad))
  }
})

test('默认那条的上下文长度、最大输出换成 default 实际落到的那个推来的值，其余模型也带最大输出', () => {
  const current = { providers: { gw: { models: [
    { id: 'default', name: '工作空间默认模型', contextWindow: 131072, input: ['text', 'image'] },
  ] } } }
  // 别名不叫 default，靠标记认出 default 落到的那个
  const landed = withModels(current, 'gw', 'default', modelListOf([
    { id: 'qwen', name: 'qwen3.8-27b', contextWindow: 32768, maxTokens: 8192, vision: false, default: true },
    { id: 'ds', name: 'DeepSeek', vision: false },
  ]), 131072)
  assert.deepEqual(landed.providers.gw.models, [
    { id: 'default', name: '工作空间默认模型', contextWindow: 32768, maxTokens: 8192, input: ['text', 'image'] },
    { id: 'qwen', name: 'qwen3.8-27b', contextWindow: 32768, maxTokens: 8192, input: ['text'] },
    { id: 'ds', name: 'DeepSeek', contextWindow: 131072, input: ['text'] },
  ])
  // 别名就叫 default 的：按它；没推这两个值的照旧用配置档的
  const named = withModels(current, 'gw', 'default',
    modelListOf([{ id: 'default', name: 'qwen', contextWindow: 65535, vision: false }]), 131072)
  assert.deepEqual(named.providers.gw.models, [
    { id: 'default', name: '工作空间默认模型', contextWindow: 65535, input: ['text', 'image'] },
  ])
  const bare = withModels(current, 'gw', 'default', modelListOf([{ id: 'default', name: 'qwen', vision: false }]), 131072)
  assert.deepEqual(bare.providers.gw.models, current.providers.gw.models)
  assert.throws(() => modelListOf([{ id: 'a', name: 'x', maxTokens: 0 }]))
})

test('后台任务选了哪个，辅助模型就指到哪个；没选交给官方跟主模型', () => {
  const list = modelListOf([{ id: 'big', name: '大', default: true }, { id: 'small', name: '小', background: true }])
  assert.deepEqual(auxiliaryModelOf('gw', list), { provider: 'gw', model: 'small' })
  assert.equal(auxiliaryModelOf('gw', modelListOf([{ id: 'big', name: '大', default: true }])), 'automatic')
})

test('真实宿主：会话标题用后台任务模型，取消后跟这段对话的模型，回答不受影响', async () => {
  const isTitle = body => String(body?.messages?.[0]?.content ?? '').startsWith('Create a concise title')
  const gateway = await startOpenAiStub({ pick: body => ({ text: isTitle(body) ? '差旅报销' : '好的' }), token: () => TOKEN })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: TOKEN,
  }, { patches: [fileURLToPath(new URL('./overlays/session-title.yml', import.meta.url))] })
  const titled = frame => frame.data?.type === 'session/title' && frame.data.data.title === '差旅报销'
  const modelsOf = async (sessionId) => {
    const from = gateway.requests.length
    await host.call('POST', '/v1/sessions', { sessionId })
    await host.call('POST', `/v1/sessions/${sessionId}/messages`, { text: '帮我整理差旅报销' })
    let ended = false
    let named = false
    await collectEvents(host, sessionId, (frame) => {
      ended ||= isTurnEnd(frame)
      named ||= titled(frame)
      return ended && named
    })
    const bodies = gateway.requests.slice(from).map(r => r.body)
    return { title: bodies.find(isTitle)?.model, answer: bodies.find(b => !isTitle(b))?.model }
  }
  try {
    const small = { id: 'kw-small', name: '小' }
    assert.equal((await host.call('PUT', '/v1/models', { models: [{ ...small, background: true }] })).status, 200)
    assert.deepEqual(await modelsOf('ti-1'), { title: 'kw-small', answer: 'kw-chat' })
    assert.equal((await host.call('PUT', '/v1/models', { models: [small] })).status, 200)
    assert.deepEqual(await modelsOf('ti-2'), { title: 'kw-chat', answer: 'kw-chat' })
  } finally {
    await host.stop()
    await gateway.close()
  }
})

test('真实宿主：推清单后按对话选模型，之后的消息沿用；没推过的模型拒收', async () => {
  const gateway = await startOpenAiStub({ script: [{ text: '第一句' }, { text: '第二句' }, { text: '第三句' }], token: () => TOKEN })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: TOKEN,
  })
  try {
    const bad = await host.call('PUT', '/v1/models', { models: [{ id: 'bad id', name: 'x' }] })
    assert.equal(bad.status, 400)
    // 不带上下文长度：宿主按配置档的默认窗口（131072）。小于官方压缩余量（65536）的窗口切过去会被压缩预检拒掉
    const synced = await host.call('PUT', '/v1/models', { models: [{ id: 'kw-pro', name: 'Pro' }] })
    assert.equal(synced.status, 200, JSON.stringify(synced.body))
    assert.deepEqual(synced.body, { models: 2 })

    await host.call('POST', '/v1/sessions', { sessionId: 'ms-1' })
    const unknown = await host.call('POST', '/v1/sessions/ms-1/messages', { text: '你好', model: 'kw-nope' })
    assert.equal(unknown.status, 409)
    assert.equal(unknown.body.error.code, 'model_unknown')

    await host.call('POST', '/v1/sessions/ms-1/messages', { text: '第一问' })
    let frames = await collectEvents(host, 'ms-1', isTurnEnd)
    assert.equal(chatRequests(gateway).at(-1).body.model, 'kw-chat', '没选时用配置档里的默认模型')

    await host.call('POST', '/v1/sessions/ms-1/messages', { text: '第二问', model: 'kw-pro' })
    frames = await collectEvents(host, 'ms-1', isTurnEnd, { after: frames.positions })
    assert.equal(chatRequests(gateway).at(-1).body.model, 'kw-pro', '选了就换')

    await host.call('POST', '/v1/sessions/ms-1/messages', { text: '第三问' })
    await collectEvents(host, 'ms-1', isTurnEnd, { after: frames.positions })
    assert.equal(chatRequests(gateway).at(-1).body.model, 'kw-pro', '之后不带也沿用这段对话选的')
  } finally {
    await host.stop()
    await gateway.close()
  }
})
