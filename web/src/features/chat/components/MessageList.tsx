/** 消息列表：按时间线渲染用户气泡、定时任务这类自动发起的通知与助手轮次，新内容出现时滚到底部。 */
import type { AttachmentChip } from '../../../api/attachments';
import { previewKindOf } from '../../preview/previewKind';
import { useFileOpener } from './fileLinkContext';
import { useEffect, useMemo, useRef } from 'react';
import { LoadingIndicator } from '@openai/apps-sdk-ui/components/Indicator';
import { selectAwaitingReply, selectRunState } from '../events/selectors';
import type { ChatState } from '../events/types';
import { QuestionInStream } from '../interaction/QuestionInStream';
import { TriggerNotice } from './TriggerNotice';
import { CommandNotice } from './CommandNotice';
import { CompactionNotice } from './CompactionNotice';
import { QuoteSelection } from './QuoteSelection';
import { RunRow, UserRow } from './TimelineRows';
import { useTimeline } from '../turns/useTimeline';
import type { FeedbackControls } from '../hooks/useFeedback';

interface Props {
  readonly state: ChatState;
  /** 重新生成最后一轮；不给就不显示（例如这段对话在别的电脑上执行，这里只能看） */
  readonly onRegenerate?: () => void;
  /** 撤掉最近一轮回答上方的检索条件、重新回答（参数是这一轮要去掉的全部条件）。 */
  readonly onDropConditions?: (dropped: readonly string[]) => void;
  /** 打开某一轮的运行详情（参数是 events.v1 的 run_id）。 */
  readonly onInspect?: (runId: string) => void;
  /** 每轮回答的赞、踩；没有会话时不给，回答下面就不显示赞、踩。 */
  readonly feedback?: FeedbackControls;
  /** 在这个对话里问一句（结果卡片上接着问的建议点了用） */
  readonly onAsk?: (text: string) => void;
  /** 选中回答里的一段引用追问；这里不能继续这段对话时不给 */
  readonly onQuote?: (text: string) => void;
  /** 跟着最新的（停在底部附近）：新内容来了滚到底；往上翻了是 false，不拽走（自己发消息时照样回到底部） */
  readonly follow?: boolean;
}

/** 消息上的附件：带路径、能预览的点得开 */
function sentAttachmentOpener(
  open: ((source: { readonly path: string }) => void) | undefined,
): ((item: AttachmentChip) => (() => void) | undefined) | undefined {
  if (!open) return undefined;
  return ({ name, path }) =>
    path !== undefined && previewKindOf(name) !== 'none' ? () => open({ path }) : undefined;
}

export function MessageList({
  state,
  onRegenerate,
  onDropConditions,
  onInspect,
  feedback,
  onAsk,
  onQuote,
  follow = true,
}: Props) {
  const endRef = useRef<HTMLDivElement>(null);
  // 消息上的附件同回答里的文件链接、交付卡片：这里打得开（能继续这段对话）时才点得开
  const open = useFileOpener()?.openAttachment;
  const openAttachment = useMemo(() => sentAttachmentOpener(open), [open]);
  const timeline = useTimeline(state);
  const busy = selectRunState(state) !== 'idle';
  const lastRunId = state.runOrder[state.runOrder.length - 1];

  const liveLength = (state.live?.text.length ?? 0) + (state.live?.reasoning.length ?? 0);
  // 自己刚发了消息：不管翻到哪都回到底部；别的新内容只在跟着最新的时候滚
  const sentCount = state.sent.length;
  const seenSent = useRef(sentCount);
  useEffect(() => {
    const justSent = sentCount !== seenSent.current;
    seenSent.current = sentCount;
    if (follow || justSent) endRef.current?.scrollIntoView({ block: 'end' });
  }, [state.lastId, sentCount, liveLength, follow]);

  return (
    <QuoteSelection onQuote={onQuote}>
      {timeline.map(({ entry, turn }) => {
        if (entry.type === 'user') {
          const { message } = entry;
          return (
            <UserRow key={`u-${message.localId}`} turn={turn} message={message} openerOf={openAttachment} />
          );
        }
        if (entry.type === 'run') {
          const run = state.runs[entry.runId];
          if (!run) return null;
          const last = entry.runId === lastRunId;
          return (
            <RunRow
              key={`r-${entry.runId}`}
              turn={turn}
              run={run}
              questions={state.questions}
              sources={state.citations}
              busy={busy}
              live={state.live?.runId === entry.runId ? state.live : undefined}
              onRegenerate={last ? onRegenerate : undefined}
              onDropConditions={last && !busy ? onDropConditions : undefined}
              onInspect={onInspect}
              onAsk={onAsk}
              rating={feedback?.byRun[entry.runId]?.rating ?? null}
              submitFeedback={feedback?.submit}
              retractFeedback={feedback?.retract}
            />
          );
        }
        if (entry.type === 'command') {
          return (
            <div key={`c-${entry.command.id}`} data-chat-turn={turn}>
              <CommandNotice command={entry.command} />
            </div>
          );
        }
        if (entry.type === 'compaction') {
          return (
            <div key={`k-${entry.compaction.id}`} data-chat-turn={turn}>
              <CompactionNotice compaction={entry.compaction} />
            </div>
          );
        }
        return (
          <div key={`t-${entry.trigger.id}`} data-chat-turn={turn}>
            <TriggerNotice trigger={entry.trigger} />
          </div>
        );
      })}
      {selectAwaitingReply(state) ? (
        // 和一轮回答开头的进度一样：转圈加带微光的「思考中」
        <div className="kw-assistant" aria-label="智能体回答">
          <div className="kw-process-pending" role="status">
            <LoadingIndicator size={14} />
            <span className="kw-shimmer">思考中</span>
          </div>
        </div>
      ) : null}
      {/* 不在哪一轮里的提问（卡片在输入框的位置）：对话里留下它的样子 */}
      {state.questions
        .filter((q) => q.runId === undefined)
        .map((question) => (
          <QuestionInStream key={question.id} question={question} />
        ))}
      <div ref={endRef} />
    </QuoteSelection>
  );
}
