/**
 * 个人助理的管理接口（multi-user/im-admin.mjs，宿主 HTTP 的 /v1/im/…）：扫码建机器人记到主人名下、填已有应用的凭据建
 * （先待绑定、发绑定码）、按空间和人列出、检查、启停、移除（账本一起删）。官方接入服务用假的（真扫码要连飞书）；接线用真实宿主测一次。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createImAdmin } from '../plugins/dsh-host/src/multi-user/im-admin.mjs'
import { IM_BOT } from '../plugins/dsh-host/src/multi-user/im.mjs'
import { createBindings, UNBOUND } from '../plugins/dsh-host/src/multi-user/im-binding.mjs'
import { startHost } from './support/harness.mjs'

const ALICE = { workspaceId: 'w1', userId: 'alice' }
const BOB = { workspaceId: 'w1', userId: 'bob' }

function fakeConnector() {
  const bots = new Map()
  let pending
  let seq = 0
  return {
    bots,
    requests: [],
    finishScan: () => pending.resolve(),
    failScan: error => pending.reject(error),
    async provision(request) {
      this.requests.push(request)
      request.interaction.notify({ message: 'scan', url: 'https://open.feishu.cn/page/x', code: 'ABCD' })
      await new Promise((resolve, reject) => {
        pending = { resolve, reject }
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
      seq += 1
      const bot = { id: `bot-${seq}`, platform: 'lark', label: request.label, appId: `cli_${seq}`, enabled: true, createdAt: 1, access: request.access }
      bots.set(bot.id, bot)
      return bot
    },
    async create(input) {
      this.requests.push(input)
      if ([...bots.values()].some(bot => bot.appId === input.appId)) {
        throw Object.assign(new Error(`An IM connector bot for lark:${input.appId} already exists.`), { code: 'conflict' })
      }
      seq += 1
      const { secret: _secret, ...rest } = input
      const bot = { id: `bot-${seq}`, createdAt: 1, ...rest }
      bots.set(bot.id, bot)
      return bot
    },
    async get(id) { return bots.get(id) },
    async state(id) { return bots.get(id)?.enabled ? { kind: 'running', status: {}, avatar: 'https://a/1.png' } : { kind: 'stopped' } },
    async check() { return { kind: 'incomplete', issues: [{ code: 'scopes', message: 'missing', items: ['im:chat:read'] }] } },
    async update(id, patch) { bots.set(id, { ...bots.get(id), ...patch }) },
    async remove(id) { bots.delete(id) },
  }
}

function fakeOwners() {
  const table = new Map()
  return {
    table,
    async assign(kind, id, owner) { table.set(`${kind}:${id}`, owner) },
    async release(kind, id) { return table.delete(`${kind}:${id}`) },
    async ownerOf(kind, id) { return table.get(`${kind}:${id}`) },
    async owned(kind) { return [...table].filter(([k]) => k.startsWith(`${kind}:`)).map(([k, o]) => [k.slice(kind.length + 1), o]) },
  }
}

function adminWith(connector = fakeConnector(), owners = fakeOwners()) {
  const services = { imConnector: connector, knowworkOwners: owners }
  const ctx = { get: name => services[name], logger: { info() {}, warn() {} } }
  let seq = 0
  const bindings = createBindings({ now: () => 0, code: () => String(++seq).padStart(6, '0') })
  const admin = createImAdmin(ctx, { dshHome: '/data/dsh', bindings })
  const call = (method, path, body, query = '') => admin.handle(method, path, new URLSearchParams(query), async () => body)
  return { connector, owners, bindings, call }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('扫码：先给出二维码链接和验证码，扫完记到发起人名下；参数照官方扫码创建', async () => {
  const env = adminWith()
  const [status, started] = await env.call('POST', '/v1/im/provisions', { owner: ALICE, label: ' 张三的助理 ' })
  assert.equal(status, 201)
  assert.deepEqual({ state: started.state, url: started.url, code: started.code },
    { state: 'waiting', url: 'https://open.feishu.cn/page/x', code: 'ABCD' })
  const request = env.connector.requests[0]
  assert.equal(request.label, '张三的助理')
  assert.equal(request.admitOwner, true)
  assert.deepEqual(request.options, { platform: 'feishu' })
  assert.equal(request.access.writable, true)
  assert.equal(request.access.dispatch.agentPreset, 'knowwork-im-assistant')
  assert.equal(request.access.dispatch.cwd, '/data/dsh/im-assistant')
  env.connector.finishScan()
  await settle()
  const [, done] = await env.call('GET', `/v1/im/provisions/${started.id}`)
  assert.deepEqual({ state: done.state, botId: done.botId }, { state: 'done', botId: 'bot-1' })
  assert.deepEqual(await env.owners.ownerOf(IM_BOT, 'bot-1'), ALICE)
})

test('扫码失败、放弃：给出原因，什么都不记', async () => {
  const env = adminWith()
  const [, failing] = await env.call('POST', '/v1/im/provisions', { owner: ALICE, label: '助理' })
  env.connector.failScan(Object.assign(new Error('二维码过期了'), { code: 'expired' }))
  await settle()
  assert.deepEqual((await env.call('GET', `/v1/im/provisions/${failing.id}`))[1],
    { id: failing.id, state: 'failed', owner: ALICE, url: 'https://open.feishu.cn/page/x', code: 'ABCD', error: '二维码过期了', errorCode: 'expired' })
  const [, cancelling] = await env.call('POST', '/v1/im/provisions', { owner: ALICE, label: '助理' })
  assert.deepEqual((await env.call('DELETE', `/v1/im/provisions/${cancelling.id}`))[1], { id: cancelling.id, cancelled: true })
  await settle()
  assert.equal((await env.call('GET', `/v1/im/provisions/${cancelling.id}`))[1].state, 'cancelled')
  assert.equal(env.owners.table.size, 0)
})

test('填已有应用的凭据：照官方 create，接纳名单先放占位（谁都不理），记到主人名下，发第一个绑定码', async () => {
  const env = adminWith()
  const [status, created] = await env.call('POST', '/v1/im/bots', { owner: ALICE, label: '张三的助理', appId: ' cli_a ', secret: ' s3cret ' })
  assert.equal(status, 201)
  const request = env.connector.requests[0]
  assert.deepEqual({ platform: request.platform, appId: request.appId, secret: request.secret, options: request.options },
    { platform: 'lark', appId: 'cli_a', secret: 's3cret', options: { platform: 'feishu' } })
  assert.deepEqual(request.access.users, [UNBOUND])
  assert.equal(request.access.dispatch.agentPreset, 'knowwork-im-assistant', '分派会话同扫码建的')
  assert.deepEqual({ id: created.bot.id, bound: created.bot.bound, owner: created.bot.owner }, { id: 'bot-1', bound: false, owner: ALICE })
  assert.deepEqual(created.binding, { code: '000001', expiresAt: 10 * 60_000 })
  assert.deepEqual(await env.owners.ownerOf(IM_BOT, 'bot-1'), ALICE)
  assert.ok(!JSON.stringify(created).includes('s3cret'), '密钥不回给业务服务')

  // 待绑定的可以重新要一个码；认好主人（名单换成真人）以后不再发
  const [again, binding] = await env.call('POST', '/v1/im/bots/bot-1/binding')
  assert.deepEqual([again, binding.code], [201, '000002'])
  await env.connector.update('bot-1', { access: { ...request.access, users: ['ou_alice'] } })
  assert.equal((await env.call('GET', '/v1/im/bots/bot-1'))[1].bound, true)
  await assert.rejects(env.call('POST', '/v1/im/bots/bot-1/binding'), error => error.status === 409 && error.code === 'bot_bound')
})

test('填凭据：这个应用已经接过了是 409；参数不对 400，什么都不记', async () => {
  const env = adminWith()
  await env.call('POST', '/v1/im/bots', { owner: ALICE, label: 'A', appId: 'cli_a', secret: 's' })
  await assert.rejects(env.call('POST', '/v1/im/bots', { owner: BOB, label: 'B', appId: 'cli_a', secret: 's' }),
    error => error.status === 409 && error.code === 'bot_conflict')
  for (const body of [
    { owner: ALICE, label: 'A', appId: 'cli_b', secret: '' },
    { owner: ALICE, label: 'A', appId: 'cli b', secret: 's' },
    { owner: ALICE, label: '', appId: 'cli_b', secret: 's' },
    { owner: ALICE, label: 'A', appId: 'cli_b', secret: 'x'.repeat(513) },
  ]) {
    await assert.rejects(env.call('POST', '/v1/im/bots', body), error => error.status === 400, JSON.stringify(body).slice(0, 80))
  }
  assert.deepEqual([...env.owners.table.keys()], [`${IM_BOT}:bot-1`])
})

test('账本没记上：刚建的机器人删掉，扫码落到失败、填凭据报错，不留管不了的机器人', async () => {
  const owners = fakeOwners()
  owners.assign = async () => { throw new Error('业务服务连不上') }
  const env = adminWith(fakeConnector(), owners)
  const [, started] = await env.call('POST', '/v1/im/provisions', { owner: ALICE, label: '助理' })
  env.connector.finishScan()
  await settle()
  await settle()
  const [, failed] = await env.call('GET', `/v1/im/provisions/${started.id}`)
  assert.deepEqual([failed.state, failed.error], ['failed', '业务服务连不上'])
  await assert.rejects(env.call('POST', '/v1/im/bots', { owner: ALICE, label: 'A', appId: 'cli_a', secret: 's' }), /业务服务连不上/)
  assert.equal(env.connector.bots.size, 0)
})

test('列出：按空间（和人）过滤，带上官方的运行状态；查不到的、别的空间的不列', async () => {
  const env = adminWith()
  env.connector.bots.set('bot-a', { id: 'bot-a', platform: 'lark', label: 'A', appId: 'cli_a', enabled: true, createdAt: 1 })
  env.connector.bots.set('bot-b', { id: 'bot-b', platform: 'lark', label: 'B', appId: 'cli_b', enabled: false, createdAt: 2 })
  await env.owners.assign(IM_BOT, 'bot-a', ALICE)
  await env.owners.assign(IM_BOT, 'bot-b', BOB)
  await env.owners.assign(IM_BOT, 'bot-gone', ALICE)
  await env.owners.assign(IM_BOT, 'bot-c', { workspaceId: 'w2', userId: 'alice' })
  const [, all] = await env.call('GET', '/v1/im/bots', undefined, 'workspaceId=w1')
  assert.deepEqual(all.map(bot => [bot.id, bot.owner.userId, bot.state.kind]), [['bot-a', 'alice', 'running'], ['bot-b', 'bob', 'stopped']])
  assert.equal(all[0].state.avatar, 'https://a/1.png')
  const [, mine] = await env.call('GET', '/v1/im/bots', undefined, 'workspaceId=w1&userId=alice')
  assert.deepEqual(mine.map(bot => bot.id), ['bot-a'])
})

test('检查、启停、移除：照官方接入服务做，移除时账本那一笔一起删；不归任何人的机器人一律找不到', async () => {
  const env = adminWith()
  env.connector.bots.set('bot-a', { id: 'bot-a', platform: 'lark', label: 'A', appId: 'cli_a', enabled: true, createdAt: 1 })
  await env.owners.assign(IM_BOT, 'bot-a', ALICE)
  assert.equal((await env.call('GET', '/v1/im/bots/bot-a/check'))[1].kind, 'incomplete')
  const [, stopped] = await env.call('PATCH', '/v1/im/bots/bot-a', { enabled: false })
  assert.deepEqual([stopped.enabled, stopped.state.kind], [false, 'stopped'])
  await assert.rejects(env.call('PATCH', '/v1/im/bots/bot-a', { label: '改名' }), error => error.status === 400)
  assert.deepEqual((await env.call('DELETE', '/v1/im/bots/bot-a'))[1], { id: 'bot-a', removed: true })
  assert.equal(env.connector.bots.has('bot-a'), false)
  assert.equal(await env.owners.ownerOf(IM_BOT, 'bot-a'), undefined)
  env.connector.bots.set('bot-x', { id: 'bot-x', platform: 'lark', label: 'X', appId: 'cli_x', enabled: true, createdAt: 1 })
  await assert.rejects(env.call('GET', '/v1/im/bots/bot-x'), error => error.status === 404, '账本里没有主人的机器人不给看')
})

test('参数不对一律 400；宿主没挂官方 IM 时 503', async () => {
  const env = adminWith()
  for (const [method, path, body, query] of [
    ['POST', '/v1/im/provisions', { owner: { workspaceId: 'w1' }, label: 'x' }],
    ['POST', '/v1/im/provisions', { owner: ALICE, label: '' }],
    ['POST', '/v1/im/provisions', { owner: ALICE, label: 'x'.repeat(65) }],
    ['GET', '/v1/im/bots', undefined, ''],
    ['GET', '/v1/im/bots', undefined, 'workspaceId=w1&userId=a%2Fb'],
  ]) {
    await assert.rejects(env.call(method, path, body, query), error => error.status === 400, `${method} ${path}`)
  }
  const bare = createImAdmin({ get: () => undefined, logger: { info() {} } })
  await assert.rejects(bare.handle('GET', '/v1/im/bots', new URLSearchParams('workspaceId=w1'), async () => undefined),
    error => error.status === 503)
})

test('真实宿主：/v1/im/ 接到管理接口，官方 IM 在；没有机器人时列表是空的', async () => {
  const host = await startHost({ sequence: ['success'], successText: '好' })
  try {
    assert.deepEqual(await host.call('GET', '/v1/im/bots?workspaceId=w1'), { status: 200, body: [] })
    assert.equal((await host.call('GET', '/v1/im/bots/bot-none')).status, 404)
    assert.equal((await host.call('GET', '/v1/im/bots')).status, 400)
    assert.equal((await host.call('GET', '/v1/im/provisions/nope')).status, 404)
    assert.equal((await host.call('POST', '/v1/im/bots', { owner: ALICE, label: 'A', appId: 'cli_a' })).status, 400)
    assert.equal((await host.call('POST', '/v1/im/bots/bot-none/binding')).status, 404)
  } finally {
    await host.stop()
  }
})
