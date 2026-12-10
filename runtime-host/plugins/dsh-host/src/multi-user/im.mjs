/**
 * 多用户适配层（六）：个人助理（官方 IM）。
 *
 * 官方 IM（dsh-im、dsh-im-connector、dsh-im-connector-lark 0.2.3-alpha.4）原样挂在服务端的共享宿主里（host-bundle 的补丁），
 * 这里补官方「一个宿主一个主人」下没有的：
 * 1. 会话预设 IM_ASSISTANT_PRESET：业务服务新建个人助理对话时带上，并按它判断给不给官方 im_* 工具（别的对话一律 deny）。
 *    宿主只要认得这个键，带它的会话才开得起来。不带插件，同问数的两个预设。
 * 2. 机器人归谁：属主账本里一种资源 IM_BOT（机器人 id → 空间 + 人），业务服务替人建机器人时记、移除时删。
 * 3. 会话按主人开（路由）：官方 `im/message` 是可等待的事件链（官方说明里的「路由插件」），分派会话是最里面那一个。消息交给它
 *    之前，先从账本取这个机器人的主人，请业务服务按分派会话的 ID 激活主人名下的对话（没有就新建：权限、令牌、工具收窄都按主人），
 *    再 next()。官方打开托管会话时发现同 ID 的智能体已经活着就直接共用（dsh-im src/hosting.ts 的 openNow）。同定时任务的
 *    多用户适配（activation.mjs，激活请求也用它的），只是钩子换成了 im/message。
 *    - 顺序：官方第一次给这个键建记录时会「预留」会话 ID（sessions.ts 的 reserve：ID 已被 IM 之外的会话占着就拒绝，防止接管
 *      别人的会话），所以不能先激活。先用和分派会话一模一样的组合调官方 ensure 把记录建出来（dispatcher.ts 的 ensure：所有者
 *      dispatcher、组合取自来源的 dispatch；绑定先空着，分派会话自己 ensure 时补上这个聊天），再按记录里的会话 ID 激活，最后
 *      next()。先激活的话官方报「already exists outside the IM store」（12-09 实验踩过）。官方 ensure 整条替换记录（连绑定），
 *      所以记录已经在时只读不写；
 *    - 激活不成（没登记主人、业务服务拒绝、连不上）：回一句原因，不交给官方。分派会话的预设是一个没登记的名字（业务服务建机器人
 *      时填），官方自己去开也会失败，不会冒出一个不受管控的智能体；
 *    - 不管的情况：机器人的 dispatch 改了（组合变了），官方分派会话会先重置、换一代会话 ID，这条消息投到的新 ID 没被激活，按上一条
 *      失败；下一条消息读到新记录就正常了。我们不改 dispatch。
 *    12-09 试过「官方原样」（不激活，官方自己开会话）：第一轮就被 remote-fs 拒绝，宿主不碰本机文件，会话的读写落到业务服务按对话开
 *    的沙箱，官方自己开的会话没有沙箱。官方 IM 没有像定时任务 schedule/resolve-agent 那样留给嵌入方的事件，留的是「同 ID 已活着
 *    就共用」，所以照这里激活。
 * 4. 回答怎么发出去：照官方默认（分派会话 output 为 none），只由模型调 im_reply、im_send 发，不挂输出渲染器（试过挂渲染器，
 *    模型自己发一遍、渲染器又发一遍）。
 * 5. 认主人：填已有应用凭据建的机器人先谁都不理，主人私聊发绑定码认领（im-binding.mjs，监听挂在这里）。
 */

import { createActivationClient } from './activation.mjs'
import { getSession } from '../state.mjs'
import { registerSessionPreset } from '../plugin-presets.mjs'
import { bindingListener, bindings } from './im-binding.mjs'

export const name = 'knowwork-im-assistant'

// 同 server/src/knowwork_server/profile/snapshot.py 的 IM_ASSISTANT_PRESET
export const IM_ASSISTANT_PRESET = 'im-assistant'
// 属主账本里机器人这一种资源
export const IM_BOT = 'im-bot'

const SOURCE_PREFIX = 'im-connector:'
const DISPATCHER_PREFIX = 'im:dispatcher:'

/** 分派会话的记录参数（照 dsh-im 0.2.3-alpha.4 src/dispatcher.ts 的 ensure；所有者是它的 DISPATCHER_OWNER，没导出） */
export function dispatcherSpec(key, dispatch) {
  return {
    key,
    owner: 'dispatcher',
    composition: {
      agentPreset: dispatch.agentPreset, cwd: dispatch.cwd, provider: dispatch.provider, model: dispatch.model,
      ...dispatch.restrict === undefined ? {} : { restrict: dispatch.restrict },
    },
    bindings: [],
    output: dispatch.output,
  }
}

/**
 * im/message 事件链上的路由：接入服务机器人带分派会话的消息，先激活主人名下的对话再交给官方。
 * @param {{
 *   sessions: { get: (key: string) => any, ensure: (spec: object) => Promise<any> },
 *   ownerOf: (botId: string) => Promise<{ workspaceId: string, userId: string } | undefined>,
 *   activate: (request: { kind: string, sessionId: string, owner: object }) => Promise<void>,
 *   liveAgent: (sessionId: string) => boolean,
 *   log: { info: Function, warn: Function },
 * }} deps
 */
export function routeToOwner({ sessions, ownerOf, activate, liveAgent, log }) {
  return async (event, next) => {
    const source = String(event.source?.id ?? '')
    if (!source.startsWith(SOURCE_PREFIX) || !event.source.dispatch) return next()
    const botId = source.slice(SOURCE_PREFIX.length)
    const key = `${DISPATCHER_PREFIX}${source}`
    try {
      const owner = await ownerOf(botId)
      if (owner === undefined) throw new Error('这个助理没有登记主人')
      const record = sessions.get(key) ?? await sessions.ensure(dispatcherSpec(key, event.source.dispatch))
      const sessionId = String(record.sessionId)
      await activate({ kind: 'im', sessionId, owner })
      if (!liveAgent(sessionId)) throw new Error(`宿主上没有会话 ${sessionId} 的活智能体`)
      log.info('im assistant: activated %s for %s:%s, handing over to the official dispatcher', sessionId,
        owner.workspaceId, owner.userId)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      log.warn('im assistant: bot %s: %s', botId, reason)
      await event.reply(`个人助理现在用不了：${reason}`).catch(() => {})
      return { kind: 'handled', by: name }
    }
    return next()
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  ctx.effect(() => registerSessionPreset(IM_ASSISTANT_PRESET, { rows: [] }), `knowwork.session-preset.${IM_ASSISTANT_PRESET}`)
  const activations = createActivationClient()
  ctx.inject(['im', 'agents', 'knowworkOwners'], scoped => {
    scoped.on('im/message', routeToOwner({
      sessions: scoped.im.sessions,
      ownerOf: botId => scoped.knowworkOwners.ownerOf(IM_BOT, botId),
      activate: request => activations.activate(request),
      liveAgent: sessionId => {
        const agent = getSession(sessionId)?.agent
        return agent !== undefined && scoped.agents.get(agent.id) === agent
      },
      log: scoped.logger,
    }))
  })
  ctx.inject(['imConnector'], scoped => {
    scoped.on('message', bindingListener({ connector: scoped.imConnector, bindings, log: scoped.logger }))
  })
}
