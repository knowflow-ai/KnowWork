/**
 * 这段对话的长任务目标面板要不要藏起来：扩展经插槽 chat.goal 说「这段对话的进度归我管」时藏（目标照常在后台续跑）。
 * 登记的都是钩子，登记表启动时就定了，每次渲染调的个数和顺序一样。
 */
import { slotItems } from '../../slots/registry';

export function useGoalOwned(conversationId: string): boolean {
  return slotItems('chat.goal')
    .map((owner) => owner.useOwns(conversationId))
    .some(Boolean);
}
