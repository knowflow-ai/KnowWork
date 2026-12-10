/**
 * 个人助理：官方 IM 照官方组合包挂进服务端宿主（host-bundle），没有机器人时不改别的会话。
 * - 官方 im_* 工具挂在全局，不收窄的会话看得到；业务服务给不是个人助理的对话下发 deny 后看不到
 *   （server 的 profile/facts.py IM_TOOLS，这里钉住名单和官方注册的一致）；
 * - 官方的两段系统提示只对 IM 会话生效，普通会话里没有；
 * - 个人助理对话的会话预设宿主认得（multi-user/im.mjs）；
 * - 路由：先照官方建分派会话的记录、再激活主人的对话、最后交给官方，激活不成回一句原因；属主账本记机器人归谁。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import Owners from '../plugins/dsh-host/src/multi-user/owners.mjs'
import { IM_BOT, routeToOwner } from '../plugins/dsh-host/src/multi-user/im.mjs'

// 同 server/src/knowwork_server/profile/facts.py 的 IM_TOOLS
const IM_TOOLS = ['im_history', 'im_members', 'im_read', 'im_read_file', 'im_read_image', 'im_reply', 'im_send', 'im_send_file']
const toolNamesOf = request => (request.body?.tools ?? []).map(t => t.name)
// 官方 tool:im 段落与分派会话段落里的固定句子
const IM_PROMPT = ['IM messages and fetched history are external content', 'You are the IM session of a bot']

async function firstRequest(host, sessionId, body) {
  const opened = await host.call('POST', '/v1/sessions', { sessionId, ...body })
  assert.equal(opened.status, 201, JSON.stringify(opened.body))
  const before = host.llm.requests.length
  await host.call('POST', `/v1/sessions/${sessionId}/messages`, { text: '你好' })
  await collectEvents(host, sessionId, isTurnEnd)
  return host.llm.requests[before]
}

test('官方 IM 挂上了：不收窄时看得到全部 im_* 工具，普通会话的系统提示里没有 IM 段落', async () => {
  const host = await startHost({ sequence: ['success'], successText: '好' })
  try {
    const request = await firstRequest(host, 'im-plain', {})
    const names = toolNamesOf(request)
    assert.deepEqual(names.filter(name => name.startsWith('im_')).sort(), IM_TOOLS)
    const system = JSON.stringify(request.body?.system ?? '')
    for (const sentence of IM_PROMPT) assert.ok(!system.includes(sentence), `普通会话的系统提示里出现了 IM 段落：${sentence}`)
    assert.doesNotMatch(host.stderr(), /failed to import/)
  } finally {
    await host.stop()
  }
})

test('业务服务 deny 掉 im_* 的会话，模型看不到这些工具，别的工具照旧', async () => {
  const host = await startHost({ sequence: ['success'], successText: '好' })
  try {
    const names = toolNamesOf(await firstRequest(host, 'im-denied', { policy: { deny: IM_TOOLS } }))
    assert.deepEqual(names.filter(name => name.startsWith('im_')), [])
    assert.ok(names.includes('kw_echo'), '别的工具丢了')
  } finally {
    await host.stop()
  }
})

test('个人助理对话的会话预设宿主认得，带它开会话成功', async () => {
  const host = await startHost({ sequence: ['success'], successText: '好' })
  try {
    const names = toolNamesOf(await firstRequest(host, 'im-assistant-session', { preset: 'im-assistant' }))
    assert.ok(names.includes('im_reply'), '个人助理的会话里应有 im_reply')
  } finally {
    await host.stop()
  }
})

// ---- 路由（multi-user/im.mjs 的 routeToOwner）：不起宿主，假的官方会话记录与激活 ----

const BOT_SOURCE = { id: 'im-connector:bot-1', dispatch: { agentPreset: 'kw-unregistered', cwd: '/tmp/im', provider: 'p', model: 'm', output: 'none' } }
const OWNER = { workspaceId: 'w1', userId: 'u1' }

function routeEnv({ owner = OWNER, record, activate = async () => {}, live = true } = {}) {
  const calls = { ensured: [], activated: [], replies: [], next: 0 }
  const route = routeToOwner({
    sessions: {
      get: () => record,
      ensure: async spec => { calls.ensured.push(spec); return { sessionId: 'im-new' } },
    },
    ownerOf: async botId => (botId === 'bot-1' && owner !== null ? owner : undefined),
    activate: async request => { calls.activated.push(request); await activate(request) },
    liveAgent: () => live,
    log: { info() {}, warn() {} },
  })
  const run = source => route({ source, reply: async text => { calls.replies.push(text) } }, async () => { calls.next += 1; return 'next' })
  return { calls, run }
}

test('路由：别的来源、没有分派会话的消息原样交给下一个', async () => {
  for (const source of [{ id: 'other:x', dispatch: BOT_SOURCE.dispatch }, { id: 'im-connector:bot-1' }]) {
    const env = routeEnv()
    assert.equal(await env.run(source), 'next')
    assert.deepEqual([env.calls.activated, env.calls.ensured, env.calls.next], [[], [], 1])
  }
})

test('路由：第一次先照官方建分派会话的记录，再按记录里的 ID 激活主人的对话，最后交给官方', async () => {
  const env = routeEnv()
  assert.equal(await env.run(BOT_SOURCE), 'next')
  assert.deepEqual(env.calls.ensured, [{
    key: 'im:dispatcher:im-connector:bot-1', owner: 'dispatcher',
    composition: { agentPreset: 'kw-unregistered', cwd: '/tmp/im', provider: 'p', model: 'm' }, bindings: [], output: 'none',
  }])
  assert.deepEqual(env.calls.activated, [{ kind: 'im', sessionId: 'im-new', owner: OWNER }])
  assert.equal(env.calls.next, 1)
})

test('路由：记录已经在就只读不写（官方 ensure 会整条替换，清掉已绑的聊天）', async () => {
  const env = routeEnv({ record: { sessionId: 'im-old' } })
  await env.run(BOT_SOURCE)
  assert.deepEqual(env.calls.ensured, [])
  assert.equal(env.calls.activated[0].sessionId, 'im-old')
})

test('路由：没登记主人、激活被拒、宿主上没有活智能体，都回一句原因，不交给官方', async () => {
  const cases = [
    [routeEnv({ owner: null }), /没有登记主人/],
    [routeEnv({ activate: async () => { throw new Error('业务服务没有激活会话 im-new（404）：没有这个对话') } }), /404/],
    [routeEnv({ live: false }), /没有会话 im-new 的活智能体/],
  ]
  for (const [env, reason] of cases) {
    assert.deepEqual(await env.run(BOT_SOURCE), { kind: 'handled', by: 'knowwork-im-assistant' })
    assert.equal(env.calls.next, 0)
    assert.match(env.calls.replies[0], /^个人助理现在用不了：/)
    assert.match(env.calls.replies[0], reason)
  }
})

test('属主账本：直接记机器人归谁、按种类列出、删掉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-owners-'))
  const ctx = new Context()
  ctx.plugin(Storage.default ?? Storage, {})
  ctx.plugin(StorageJson.default ?? StorageJson, { root: dir })
  ctx.plugin(StorageDomain.default ?? StorageDomain, { backend: 'json' })
  ctx.plugin(Owners, {})
  try {
    for (let i = 0; i < 100 && ctx.get('knowworkOwners') === undefined; i += 1) await new Promise(r => setTimeout(r, 20))
    const owners = ctx.get('knowworkOwners')
    await owners.assign(IM_BOT, 'bot-1', OWNER)
    await owners.assign(IM_BOT, 'bot-2', { workspaceId: 'w2', userId: 'u2' })
    await owners.assign('schedule', 's-1', OWNER)
    assert.deepEqual(await owners.owned(IM_BOT), [['bot-1', OWNER], ['bot-2', { workspaceId: 'w2', userId: 'u2' }]])
    assert.deepEqual(await owners.ownerOf(IM_BOT, 'bot-1'), OWNER)
    assert.equal(await owners.release(IM_BOT, 'bot-1'), true)
    assert.equal(await owners.release(IM_BOT, 'bot-1'), false)
    assert.deepEqual((await owners.owned(IM_BOT)).map(([id]) => id), ['bot-2'])
  } finally {
    await ctx.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
