/**
 * 排队：一轮还在跑时用户发来的「完成后发送」（intake.mjs 的 followup）排在智能体收件箱的「下一轮」（官方 dsh-agent-loop 的
 * inbox.nextTurn），这一轮结束后官方按顺序发。这里按会话列出、修改它们，页面的排队栏（照官方 QueueDock）用。
 *
 * 规则照官方 `dsh-api-session-controller` 0.4.0-rc.1 的 updateQueue、resumeQueue（我们的宿主不挂官方会话控制器——它是官方网页客户端
 * 那条 Remote 协议——只照它的规则，登记在 official-copies.json）：
 * - 编辑：只收文字、不能全是空白；整条换成新内容、编号不变；
 * - 删除：从收件箱去掉；
 * - 插话：只对「下一轮」里的、而且这一轮还在跑——从收件箱拿出来交给正在跑的这一轮（agent.steer）；
 * - 接着发：点停止时排着的照官方留着（http-host.mjs 的 cancel），叫醒智能体从头一条开始发；
 * - 找不到（已经发出去、被取消、会话不在）是 queue_item_not_found；不能插话是 steer_unavailable。
 *
 * 和官方不同的两处：
 * - 我们发出的用户消息在原话之后还跟着附件、@ 的说明块（都是文字块，intake.mjs）。编辑只换第一块原话，后面的照留，
 *   官方整份替换会把附件与 @ 一起丢掉；列出时也只给原话；
 * - 官方删除时回收这条用官方上传接口带的文件（fileUploads.retirePrompt），我们的附件由业务服务管、不在宿主上，没有这一步；
 *   改为去掉宿主为这条记下的回答方式（state.answerModes，按消息编号）。
 * 会话没开着（被空闲释放、宿主重启）时这里列不出也改不了：官方此时会先恢复智能体，宿主恢复会话由业务服务决定，这里按
 * 会话不在报。有排着的消息时不做空闲释放（idle-sessions.mjs），宿主崩了重开的排着的从会话日志里回来（官方收件箱投影）。
 */
import { HostError } from './intake.mjs'
import { getSession } from './state.mjs'

export const QUEUE_ACTIONS = new Set(['edit', 'remove', 'steer'])
const MAX_TEXT = 100_000

const isUser = message => message?.source?.kind === 'user'
/** 第一块文字（用户原话）；第一块不是文字的（没有这种发法）给空 */
const leadText = content => (Array.isArray(content) && content[0]?.type === 'text' ? String(content[0].text) : '')

/**
 * @param {{ agentOf: (sessionId: string) => any }} deps agentOf 拿这段会话正在运行的智能体（不在就抛）
 */
export function createQueue({ agentOf }) {
  function liveAgent(sessionId) {
    try {
      return agentOf(sessionId)
    } catch {
      return undefined
    }
  }

  /** 下一轮排着的用户消息（按发出顺序）：编号与原话 */
  function listQueue(sessionId) {
    const agent = liveAgent(sessionId)
    if (agent === undefined) return []
    return agent.inbox.nextTurn.filter(isUser).map(message => ({ id: String(message.id), text: leadText(message.content) }))
  }

  /**
   * 改一条排着的消息。
   * @param {string} sessionId
   * @param {string} itemId 消息编号
   * @param {{ kind?: unknown, text?: unknown }} body
   */
  function updateQueue(sessionId, itemId, body) {
    const kind = body?.kind
    if (!QUEUE_ACTIONS.has(kind)) throw new HostError(400, 'invalid_request', 'kind 只能是 edit、remove 或 steer')
    if (kind === 'edit' && (typeof body.text !== 'string' || body.text.trim() === '' || body.text.length > MAX_TEXT)) {
      throw new HostError(400, 'invalid_request', '改后的内容不能为空')
    }
    const agent = liveAgent(sessionId)
    const nextTurn = agent?.inbox.nextTurn.find(message => String(message.id) === itemId)
    const nextStep = agent?.inbox.nextStep.find(message => String(message.id) === itemId)
    const message = nextTurn ?? nextStep
    if (agent === undefined || message === undefined || !isUser(message)) {
      throw new HostError(404, 'queue_item_not_found', `排队的消息已经发出或不在了：${itemId}`)
    }
    if (kind === 'steer' && (nextTurn === undefined || agent.status !== 'running')) {
      throw new HostError(409, 'steer_unavailable', '这一轮已经结束，不能插话了')
    }
    if (kind === 'edit') {
      const content = [{ type: 'text', text: body.text }, ...message.content.slice(1)]
      agent.inbox.replace(message.id, Object.freeze({ ...message, content: Object.freeze(content) }))
    } else if (kind === 'remove') {
      agent.inbox.remove(message.id)
      getSession(sessionId)?.answerModes.delete(itemId)
    } else {
      agent.inbox.remove(message.id)
      agent.steer(message)
    }
    return { accepted: true }
  }

  /** 停止以后接着发排着的（官方 resumeQueue）；没有排着的报找不到，免得页面以为已经接着发了 */
  function resumeQueue(sessionId) {
    const agent = agentOf(sessionId)
    if (!agent.inbox.hasPending) throw new HostError(404, 'queue_item_not_found', '没有排队的消息')
    agent.wake()
    return { accepted: true }
  }

  return { listQueue, updateQueue, resumeQueue }
}
