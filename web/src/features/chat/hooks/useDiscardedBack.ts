/**
 * 一轮还在跑时发的消息排在收件箱里。用户点停止时照官方留着不发（排队栏里还在，「继续发送队列」接着发）；会话被重开、
 * 内部停止（归档、收回凭据）时官方连它一起取消了（没进对话，events.v1 的 item.failed，见 reducer
 * 的 onDiscarded）：原文放回输入框（同编辑器「AI 修改」交话的那条路，editRequest.ts），提示一句，改了再发或直接重发。
 * 每条只放一次；页面重开后本页没有这条（它从没进对话），也就不放。
 *
 * 官方的普通删除也记成取消（dsh-agent-loop 的 inbox.remove 带 outcome: canceled）：排队栏里删掉一条、插话发送（宿主
 * 先删再交给正在跑的这一轮，queue.mjs）在日志里和随停止取消分不出来。只有点按钮的这个页面知道是自己动的手，所以排队
 * 操作经 useQueueActionsByUser 包一层，删除、插话发出去之前记下编号，这里跳过它们。改原话（同一次插回同一个编号）
 * 业务服务已经不报取消了（events_v1.py 的 _inbox）。
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { toast } from '../../../ui/toastStore';
import { useComposerInbox } from '../editRequest';
import { selectDiscardedSent } from '../events/selectors';
import type { ChatState } from '../events/types';
import type { QueueActions } from '../sources';

export interface QueueActionsByUser {
  /** 包过的排队操作：删除、插话之前记下编号 */
  readonly queue: QueueActions | undefined;
  /** 这条排队消息是不是本页用户自己删掉或插话发走的 */
  readonly handledByUser: (messageId: string) => boolean;
}

export function useQueueActionsByUser(queue: QueueActions | undefined): QueueActionsByUser {
  const handled = useRef<ReadonlySet<string>>(new Set());
  const wrapped = useMemo<QueueActions | undefined>(() => {
    if (queue === undefined) return undefined;
    // 先记再发：取消的事件走事件流，可能比接口的回复先到
    const mark = (itemId: string) => {
      handled.current = new Set([...handled.current, itemId]);
    };
    return {
      edit: queue.edit,
      resume: queue.resume,
      remove: (conversationId, itemId) => {
        mark(itemId);
        return queue.remove(conversationId, itemId);
      },
      steer: (conversationId, itemId) => {
        mark(itemId);
        return queue.steer(conversationId, itemId);
      },
    };
  }, [queue]);
  const handledByUser = useCallback((messageId: string) => handled.current.has(messageId), []);
  return { queue: wrapped, handledByUser };
}

export function useDiscardedBack(
  conversationId: string,
  state: ChatState,
  handledByUser: (messageId: string) => boolean,
): void {
  const offer = useComposerInbox((inbox) => inbox.offer);
  const handled = useRef(new Set<string>());
  const discarded = selectDiscardedSent(state);
  const key = discarded.map((m) => m.localId).join('\n');
  useEffect(() => {
    const fresh = discarded.filter((m) => !handled.current.has(m.localId));
    if (fresh.length === 0) return;
    fresh.forEach((m) => handled.current.add(m.localId));
    const back = fresh.filter((m) => m.messageId === undefined || !handledByUser(m.messageId));
    if (back.length === 0) return;
    offer(conversationId, back.map((m) => m.text).join('\n\n'), false);
    const files = back.some((m) => (m.attachments?.length ?? 0) > 0) ? '；附件要重新添加' : '';
    toast.info(`这条排队的消息没有发出去，已放回输入框${files}`);
    // 只在被取消的那几条变了时处理；discarded 每次渲染都是新数组
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, conversationId, offer, handledByUser]);
}
