/**
 * 归档前问一段会话还有哪些工作在跑、停掉它们（业务服务归档对话时调，conversations/service.py 的 set_archived）。
 *
 * 照官方归档的做法（@deepseek-ai/dsh-workspace 0.4.0-rc.1 的 archiveSession）：不自己判断，派发官方这对事件，由官方各家
 * 自己答、自己停：dsh-agent 本轮回答（turn）、dsh-subagent 子智能体、dsh-jobs 后台任务、dsh-schedule 指向这段会话的定时任务。
 * 我们没挂官方工作区插件（归档、置顶按人存在业务服务），只用它声明的这对事件；各家的监听装在各自的服务里，不依赖工作区插件。
 * 会话没开着也能问、能停：后台任务、定时任务按存下来的记录答，本轮回答只在开着时才有。
 */

/** 在跑的工作：官方的 SessionActivity 列表（{ kind, items? }），没有为空。 */
export async function sessionActivity(ctx, sessionId) {
  return await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
}

/**
 * 停掉在跑的工作：各家走用户自己点停止的那条路（本轮回答按用户停止取消，会话日志正常收尾，取消归档后还能接着聊），
 * 不等停稳。某一家停失败只记日志，同官方：归档不撤回。
 */
export async function stopSessionActivity(ctx, sessionId) {
  try {
    await ctx.parallel('workspace/session-stop', { sessionIds: [sessionId] })
  } catch (error) {
    // ctx.parallel 等所有监听都结束，有失败的合成一个 AggregateError 抛出
    const failures = error instanceof AggregateError ? error.errors : [error]
    for (const failure of failures) {
      ctx.logger.warn('stopping the work of session %s failed: %s', sessionId, failure instanceof Error ? failure.message : String(failure))
    }
  }
}
