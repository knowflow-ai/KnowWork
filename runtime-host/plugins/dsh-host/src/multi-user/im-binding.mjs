/**
 * 个人助理认主人：用已有飞书应用的凭据建的机器人（im-admin.mjs 的 POST /v1/im/bots）。
 *
 * 扫码建的机器人，官方从飞书那里拿到扫码人，接纳名单里直接只有他（provision 的 admitOwner）。填凭据建的没有创建者，官方的
 * 默认做法是名单留空、谁都能和它对话（dsh-client-ui-im-connector 0.2.3-alpha.4 的「使用已有凭据」），这不符合个人助理
 * 「只听主人的」。主人在飞书里的用户 ID 每个应用各不相同（open_id），也借不了别的应用的，只能在这个应用里认一次：
 * - 建的时候接纳名单只放一个占位 ID（UNBOUND，没有哪个飞书用户的 ID 长这样），官方的接纳规则谁都对不上，消息不存、不分派；
 * - 业务服务把宿主发的 6 位绑定码给主人看，主人在飞书里私聊机器人发这个码。平台消息在官方判接纳之前就会发出 satori 的
 *   message 事件（cordis-plugin-im-core 的 Bot.receive → dispatch），这里在那上面认码：对上了就把接纳名单换成发码的人
 *   （官方 update 只换规则、不重启机器人），之后的消息照常走官方接纳和路由插件（im.mjs）；
 * - 码 10 分钟有效、错 5 次作废，只存在宿主内存里：宿主重启了就在网页上重新生成，机器人照旧是待绑定。
 * 官方没有这一步，算我们补的；接纳规则、分派仍是官方的。
 */

import { randomInt } from 'node:crypto'

// 待绑定时接纳名单里唯一的一项：带冒号，不会是哪个平台用户的 ID
export const UNBOUND = 'knowwork:unbound'
export const CODE_TTL_MS = 10 * 60_000
export const MAX_TRIES = 5

/** 机器人还没认主人：接纳名单只有占位那一项 */
export const isUnbound = access => Array.isArray(access?.users) && access.users.length === 1 && access.users[0] === UNBOUND

const sixDigits = () => String(randomInt(0, 1_000_000)).padStart(6, '0')

/**
 * 消息里的纯文字（元素树里 text 节点的 content 连起来；飞书的文字消息外面包一层 p）。认码只要这些。
 * 不用官方 im-core 的 toText：管理接口在 http-host 里，那是和桌面端本机宿主共用的通用层，桌面端没装官方 IM 的包。
 */
export function plainText(node) {
  if (node === null || typeof node !== 'object') return ''
  if (node.type === 'text') return String(node.attrs?.content ?? '')
  return Array.isArray(node.children) ? node.children.map(plainText).join('') : ''
}

/**
 * 每个待绑定机器人当前的绑定码。
 * @param {{ now?: () => number, code?: () => string }} [options]
 */
export function createBindings(options = {}) {
  const now = options.now ?? Date.now
  const nextCode = options.code ?? sixDigits
  const pending = new Map()
  return {
    /** 给这个机器人发一个新码（旧码作废） */
    issue(botId) {
      const entry = { code: nextCode(), expiresAt: now() + CODE_TTL_MS, tries: 0 }
      pending.set(botId, entry)
      return { code: entry.code, expiresAt: entry.expiresAt }
    },
    /**
     * 有人发来一句话：bound 对上了（码随即作废），wrong 不对，locked 错太多次作废了，none 没有有效的码。
     * @param {string} botId
     * @param {string} text
     */
    attempt(botId, text) {
      const entry = pending.get(botId)
      if (entry === undefined || entry.expiresAt <= now()) {
        pending.delete(botId)
        return 'none'
      }
      if (text === entry.code) {
        pending.delete(botId)
        return 'bound'
      }
      const tries = entry.tries + 1
      if (tries >= MAX_TRIES) {
        pending.delete(botId)
        return 'locked'
      }
      pending.set(botId, { ...entry, tries })
      return 'wrong'
    },
    forget(botId) {
      pending.delete(botId)
    },
  }
}

// 进程里只有一份：管理接口（im-admin.mjs，http-host 里）发码，im.mjs 插件里的监听认码
export const bindings = createBindings()

const REPLIES = {
  bound: '绑定好了。以后这个助理只听你的，有事直接在这里吩咐它。',
  wrong: '绑定码不对，请核对 KnowWork 网页上显示的 6 位数字。',
  locked: '绑定码错了太多次，已经作废。请在 KnowWork 网页上重新生成一个。',
  none: '这个助理还没绑定主人。请主人在 KnowWork 网页的「个人设置 → 个人助理」里生成绑定码，再私聊发给我。',
}

/**
 * satori 的 message 事件监听：待绑定机器人的私聊里认绑定码。
 * @param {{
 *   connector: { list: () => any[], update: (id: string, patch: object) => Promise<unknown> },
 *   bindings: ReturnType<typeof createBindings>,
 *   log: { info: Function, warn: Function },
 * }} deps
 */
export function bindingListener({ connector, bindings: codes, log }) {
  return async session => {
    const message = session.message
    if (session.type !== 'message' || message === undefined) return
    // 只认私聊；有的平台会把机器人自己发的消息也推回来
    if (message.chat?.type !== 'direct' || message.sender?.id === session.bot.selfId) return
    const bot = connector.list().find(item => item.satoriId === session.bot.id)
    if (bot === undefined || !isUnbound(bot.access)) return
    const outcome = codes.attempt(bot.id, plainText(message.content).trim())
    try {
      if (outcome === 'bound') {
        await connector.update(bot.id, { access: { ...bot.access, users: [message.sender.id] } })
        log.info('im assistant: bot %s bound to its owner', bot.id)
      }
      await session.bot.send({ chat: message.chat, referrer: message.referrer }, REPLIES[outcome])
    } catch (error) {
      log.warn('im assistant: binding bot %s failed: %s', bot.id, error instanceof Error ? error.message : String(error))
    }
  }
}
