/**
 * 个人助理认主人（multi-user/im-binding.mjs）：填已有应用凭据建的机器人先谁都不理，主人私聊发绑定码认领。
 * - 绑定码：10 分钟有效、错 5 次作废、重新发旧码作废；
 * - 认码挂在 satori 的 message 事件上：用官方 im-core 自带的假适配器真走一遍「平台消息 → 事件 → 认码 → 换接纳名单 → 回话」，
 *   群聊、已绑定的、别的机器人的消息都不管。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session } from '@deepseek-ai/cordis-plugin-im-core'
import { createTextMode, mountFakeAdapter } from '@deepseek-ai/cordis-plugin-im-core/testing'
import {
  bindingListener, CODE_TTL_MS, createBindings, isUnbound, MAX_TRIES, plainText, UNBOUND,
} from '../plugins/dsh-host/src/multi-user/im-binding.mjs'

test('绑定码：对上就作废；错到第 5 次作废；过期作废；重新发旧码作废', () => {
  let clock = 1_000
  let seq = 0
  const codes = createBindings({ now: () => clock, code: () => String(++seq).padStart(6, '0') })
  const first = codes.issue('bot-1')
  assert.deepEqual(first, { code: '000001', expiresAt: 1_000 + CODE_TTL_MS })
  assert.equal(codes.attempt('bot-1', '000001'), 'bound')
  assert.equal(codes.attempt('bot-1', '000001'), 'none', '用过的码不能再用')

  codes.issue('bot-1')
  for (let i = 1; i < MAX_TRIES; i += 1) assert.equal(codes.attempt('bot-1', '999999'), 'wrong')
  assert.equal(codes.attempt('bot-1', '999999'), 'locked')
  assert.equal(codes.attempt('bot-1', '000002'), 'none', '作废后对的码也不认')

  const old = codes.issue('bot-1')
  const fresh = codes.issue('bot-1')
  assert.equal(codes.attempt('bot-1', old.code), 'wrong', '重新发以后旧码不认')
  clock += CODE_TTL_MS
  assert.equal(codes.attempt('bot-1', fresh.code), 'none', '过期了')
  assert.equal(codes.attempt('bot-2', '000001'), 'none', '没发过码的机器人')
})

test('待绑定：接纳名单只有占位那一项；消息文字取元素树里的 text', () => {
  assert.equal(isUnbound({ users: [UNBOUND] }), true)
  assert.equal(isUnbound({ users: [] }), false, '空名单是谁都接纳，不是待绑定')
  assert.equal(isUnbound({ users: ['ou_alice'] }), false)
  const feishu = { type: 'message', attrs: {}, children: [{ type: 'p', attrs: {}, children: [{ type: 'text', attrs: { content: ' 123456 ' }, children: [] }] }] }
  assert.equal(plainText(feishu).trim(), '123456')
})

const BOT = 'lark:cli_x'

function fakeConnector(access) {
  const bots = [{ id: 'bot-1', satoriId: BOT, access }]
  return {
    updates: [],
    list: () => bots,
    async update(id, patch) {
      this.updates.push([id, patch])
      Object.assign(bots.find(bot => bot.id === id), patch)
    },
  }
}

function inbound(bot, { text, from = 'ou_alice', chat = { id: 'oc_dm', type: 'direct' } }) {
  const content = { type: 'message', attrs: {}, children: [{ type: 'p', attrs: {}, children: [{ type: 'text', attrs: { content: text }, children: [] }] }] }
  return new Session(bot, {
    type: 'message',
    message: { id: `m-${text}`, chat, sender: { id: from }, content, mentions: { self: false, all: false, users: [] }, time: 1, referrer: undefined },
  })
}

async function harness(access) {
  const { ctx, bot } = await mountFakeAdapter({ id: BOT, platform: 'lark', selfId: 'ou_bot', modes: { text: createTextMode() } })
  const connector = fakeConnector(access)
  const codes = createBindings({ code: () => '123456' })
  ctx.on('message', bindingListener({ connector, bindings: codes, log: { info() {}, warn() {} } }))
  const replies = () => bot.sentPayloads().map(payload => bot.payloadText(payload))
  // 监听是异步的，事件发出后等它回完话
  const receive = async message => { await bot.receive(inbound(bot, message)); await new Promise(resolve => setTimeout(resolve, 20)) }
  return { ctx, connector, codes, receive, replies }
}

test('真走一遍：私聊发对绑定码，接纳名单换成发码的人并回一句；发错了提示；没有码时告诉怎么生成', async () => {
  const env = await harness({ chats: [], users: [UNBOUND], writable: true })
  try {
    await env.receive({ text: '在吗' })
    assert.match(env.replies().at(-1), /还没绑定主人/)
    env.codes.issue('bot-1')
    await env.receive({ text: '654321' })
    assert.match(env.replies().at(-1), /绑定码不对/)
    assert.deepEqual(env.connector.updates, [])
    await env.receive({ text: '123456' })
    assert.deepEqual(env.connector.updates, [['bot-1', { access: { chats: [], users: ['ou_alice'], writable: true } }]])
    assert.match(env.replies().at(-1), /绑定好了/)
    const before = env.replies().length
    await env.receive({ text: '123456', from: 'ou_mallory' })
    assert.equal(env.replies().length, before, '绑定以后这里不再管，消息交给官方接纳规则')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

test('群聊里的、机器人自己的消息不认码', async () => {
  const env = await harness({ chats: [], users: [UNBOUND], writable: true })
  try {
    env.codes.issue('bot-1')
    await env.receive({ text: '123456', chat: { id: 'oc_group', type: 'group' } })
    await env.receive({ text: '123456', from: 'ou_bot' })
    assert.deepEqual(env.connector.updates, [])
    assert.deepEqual(env.replies(), [])
  } finally {
    await env.ctx.fiber.dispose()
  }
})
