/**
 * 输入框正上方的排队栏：回答过程中「完成后发送」的消息排在下一轮，这一轮结束后按顺序发出去；排着的时候在这里看得到，
 * 能编辑原话、删除、插话发送（交给正在跑的这一轮）。直接用官方的排队栏组件 QueueDock
 * （@deepseek-ai/dsh-client-ui-conversation 0.4.0-rc.1 的 client/queue/QueueDock.tsx，交互与规则都是它的），这里只接数据：
 * - 收件箱（useProjection('inbox')）：业务服务推的排队快照（state.queue：下一轮里用户发的消息，只有原话，跟着的附件、@ 说明
 *   不列，所以没有图片缩略图要读，loadImage 用不上）；
 * - 会话（useSession）：在不在跑；「发送中」的几条（本页排着发出、还没被宿主收进下一轮的，selectQueueSending），官方据此
 *   先显示「发送中…」、收下后换成收件箱那一行；我们的对话都是根会话，subagent 为空；
 * - updateQueue：执行的一方给的排队操作（sources.ts 的 QueueActions）；
 * - appendToDraft：正在改的那条已经发出去了，改了一半的字接在输入框草稿后面；
 * - 文案用官方会话包的中文词典，提示走我们的 toast，排队消息的预览文字直接给原话（官方由渲染插槽画用户原话）。
 */
import { useMemo } from 'react';
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts';
import { QueueDock } from '@deepseek-ai/dsh-client-ui-conversation/src/client/queue/QueueDock.tsx';
import { translator } from '../../../official/locale';
import { valueHook } from '../../../official/store';
import { toast } from '../../../ui/toastStore';
import { useComposerInbox } from '../editRequest';
import type { QueuedView, SentMessage } from '../events/types';
import type { QueueActions } from '../sources';

const t = translator(zh);

interface QueueAction {
  readonly kind: 'edit' | 'remove' | 'steer';
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
}

export function QueueBar({
  conversationId,
  queue,
  sending,
  running,
  actions,
}: {
  readonly conversationId: string;
  readonly queue: readonly QueuedView[];
  readonly sending: readonly SentMessage[];
  readonly running: boolean;
  readonly actions: QueueActions;
}) {
  const inbox = useMemo(
    () => ({
      'next-turn': queue.map((item) => ({
        id: item.id,
        content: [{ type: 'text', text: item.text }],
        source: { kind: 'user' },
      })),
    }),
    [queue],
  );
  const session = useMemo(
    () => ({
      running,
      subagent: null,
      pendingSubmissions: sending.map((message) => ({
        requestId: message.localId,
        placement: 'queued',
        text: message.text,
        attachments: [],
      })),
    }),
    [running, sending],
  );
  const props = {
    useSession: valueHook(session),
    useProjection: (name: string) => (name === 'inbox' ? inbox : undefined),
    updateQueue: async (itemId: string, action: QueueAction) => {
      if (action.kind === 'edit') {
        const text = (action.content ?? []).map((block) => block.text ?? '').join('');
        await actions.edit(conversationId, itemId, text);
      } else if (action.kind === 'remove') {
        await actions.remove(conversationId, itemId);
      } else {
        await actions.steer(conversationId, itemId);
      }
    },
    notify: (level: 'info' | 'error', text: string) =>
      level === 'error' ? toast.error(text) : toast.info(text),
    loadImage: () => Promise.reject(new Error('排队栏不读图片')),
    appendToDraft: (text: string) => {
      useComposerInbox.getState().offer(conversationId, text, false);
      return true;
    },
    renderFactorySlot: (_name: string, slot: { readonly text?: string }) => slot.text ?? '',
    t,
  };
  // 官方属性类型带着它运行时注入的那一套（cordis 上下文、插槽登记），我们只给它真正用到的几样
  const Dock = QueueDock as unknown as (dockProps: typeof props) => ReturnType<typeof QueueDock>;
  return <Dock {...props} />;
}
