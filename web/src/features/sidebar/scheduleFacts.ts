/**
 * 会话行首的定时任务时钟与悬浮卡片里的任务，规则照官方 dsh-client-ui-schedule 0.2.3-alpha.4（session-schedule-state 的
 * selectSessionScheduleFacts、schedule-format 的 orderScheduleRecords）：
 * - 只看「在跑」的、结果投回这段对话的（我们的任务都投回发起它的那段；那段对话删了的不算）；
 * - 悬浮卡片里逾期的在前，其余按下次运行的先后，最多列两个，多的只说还有几个。
 * 数据是「我的定时任务」那一份列表（侧栏入口、定时任务页、每一行共用一个查询），不按行各问一次。
 */
import type { ScheduleTask } from '../../api/schedules';

/** 悬浮卡片里最多列几个任务（官方 SESSION_HOVER_TASK_LIMIT） */
export const HOVER_TASK_LIMIT = 2;

export function activeSchedulesByConversation(
  tasks: readonly ScheduleTask[],
): ReadonlyMap<string, readonly ScheduleTask[]> {
  const byConversation = new Map<string, readonly ScheduleTask[]>();
  for (const task of tasks) {
    if (task.status !== 'active' || task.conversationId === null || task.conversationGone) continue;
    byConversation.set(task.conversationId, [...(byConversation.get(task.conversationId) ?? []), task]);
  }
  return byConversation;
}

/** 逾期的在前，其余按下次运行的先后；一样时保持原来的顺序 */
export function orderForHover(tasks: readonly ScheduleTask[], now: number): readonly ScheduleTask[] {
  const at = (task: ScheduleTask) =>
    task.scheduledAt ? Date.parse(task.scheduledAt) : Number.POSITIVE_INFINITY;
  return tasks
    .map((task, index) => ({ task, index, time: at(task) }))
    .sort((left, right) => {
      const leftOverdue = left.time <= now;
      const rightOverdue = right.time <= now;
      if (leftOverdue !== rightOverdue) return Number(rightOverdue) - Number(leftOverdue);
      return left.time - right.time || left.index - right.index;
    })
    .map(({ task }) => task);
}
