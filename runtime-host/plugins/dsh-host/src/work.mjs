/**
 * 正在进行的工作：一段会话派出去的子智能体、放在后台跑的命令，单独看输出、单独停（页面输入框上方的那一条用）。
 * 名单与进度从会话日志里来（业务服务 events_v1.py 投影），这里只做日志给不了的三件，都交给官方服务：
 * - 此刻还在跑的有哪些：官方归档前问的那一对事件（session-activity.mjs）。宿主崩了重开，没写结束记录的任务其实已经没了，
 *   页面拿它核对；
 * - 停一件：后台任务照官方页面的停法（dsh-api-job-controller 的 kill，写明是用户停的，智能体会收到），子智能体照官方
 *   用户停止的那条路（dsh-subagent 的 interruptByUser，只停这一轮、还能接着派活）；
 * - 后台任务的输出：官方登记处留着的最近一段，按位置读，不挪动模型自己读到的位置。
 * 只认这段会话自己的：任务由官方按属主核对，子智能体核对它的根会话是不是这一段。
 */
import { HostError } from './intake.mjs'
import { sessionActivity } from './session-activity.mjs'

/** 一次最多给多少字：页面只看最后几行 */
const MAX_OUTPUT = 8_000
const KILL_REASON = 'cancelled by the user'

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function createWork(ctx) {
  const jobOf = (sessionId, id) => ctx.get('jobs')?.list(sessionId).find(job => String(job.id) === id && job.owner !== undefined)

  /** 是这段会话派出去的（隔几层都算）正在运行的子智能体 */
  function childOf(sessionId, id) {
    let agent = ctx.get('agents')?.get(id)
    const child = agent
    for (const seen = new Set(); agent !== undefined && !seen.has(agent.id); seen.add(agent.id)) {
      const { origin, parentSession } = agent.session.header ?? {}
      if (origin !== 'subagent' || parentSession === undefined) return undefined
      if (String(parentSession) === sessionId) return child
      agent = ctx.get('agents')?.get(parentSession)
    }
    return undefined
  }

  const gone = id => new HostError(404, 'work_not_found', `这件工作已经结束或不在了：${id}`)

  /** 此刻还在跑的子智能体与后台任务的编号 */
  async function list(sessionId) {
    const activity = await sessionActivity(ctx, sessionId)
    return activity.filter(entry => entry.kind === 'subagent' || entry.kind === 'job')
      .flatMap(entry => (entry.items ?? []).map(item => ({ id: String(item.id) })))
  }

  function stop(sessionId, id) {
    const job = jobOf(sessionId, id)
    if (job !== undefined) {
      ctx.get('jobs').kill(job.id, sessionId, KILL_REASON)
      return { accepted: true }
    }
    const child = childOf(sessionId, id)
    if (child === undefined || child.status !== 'running') throw gone(id)
    ctx.get('subagents').interruptByUser(child.id)
    return { accepted: true }
  }

  /** 后台任务最近的输出；truncated 是前面还有、没给的 */
  function output(sessionId, id) {
    const job = jobOf(sessionId, id)
    if (job === undefined) throw gone(id)
    const read = ctx.get('jobs').readAt(job.id, job.output.earliest, sessionId)
    const text = read.chunks.map(chunk => chunk.text).join('')
    return { text: text.slice(-MAX_OUTPUT), truncated: read.lossy || job.output.earliest > 0 || text.length > MAX_OUTPUT }
  }

  return { list, stop, output }
}
