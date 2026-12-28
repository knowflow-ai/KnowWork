/**
 * 对话里的一行：用户的一句话、智能体的一轮回答。都带记忆（照官方 dsh-client-ui-chat，每个消息节点一个 memo）：逐字输出时
 * 只有正在写的那一轮重画，历史各轮不动。原来每来一段字所有轮次都重画，三百轮的对话输出时页面一直被占满（2026-12-27 实测）。
 * 所以交进来的都要是稳定的值：回调收轮次 id 当参数、不在外面按轮新建；正在输出的只给它所在的那一轮。
 */
import { memo, useMemo } from 'react';
import type { AttachmentChip } from '../../../api/attachments';
import type { Rating } from '../../../api/feedback';
import type { FeedbackControls } from '../hooks/useFeedback';
import type { ChatState, CitationSource, QuestionView, RunView, SentMessage } from '../events/types';
import { MentionChips } from '../mentions/MentionChips';
import { AssistantTurn } from './AssistantTurn';
import { AttachmentChips } from './AttachmentChips';
import { UserText } from './UserText';

interface UserRowProps {
  readonly turn: number;
  readonly message: SentMessage;
  readonly openerOf?: (item: AttachmentChip) => (() => void) | undefined;
}

export const UserRow = memo(function UserRow({ turn, message, openerOf }: UserRowProps) {
  const sending = message.status === 'sending';
  return (
    <div data-chat-turn={turn}>
      <div className="kw-user-row">
        <AttachmentChips items={message.attachments ?? []} openerOf={openerOf} label="这条消息带的附件" />
        <MentionChips items={message.mentions ?? []} label="这条消息 @ 点名的内容" />
        {message.text ? (
          <div
            className={`kw-user-bubble${sending ? ' is-pending' : ''}`}
            data-message-bubble=""
            aria-label={sending ? '正在发送' : undefined}
          >
            <UserText text={message.text} />
          </div>
        ) : null}
      </div>
    </div>
  );
});

interface RunRowProps {
  readonly turn: number;
  readonly run: RunView;
  /** 整段对话的提问，这一行自己挑属于这一轮的（在外面挑每次都是新数组） */
  readonly questions: readonly QuestionView[];
  readonly sources?: Readonly<Record<number, CitationSource>>;
  readonly busy: boolean;
  /** 正在逐字输出的内容，只给它所在的那一轮 */
  readonly live?: ChatState['live'];
  readonly onRegenerate?: () => void;
  readonly onDropConditions?: (dropped: readonly string[]) => void;
  readonly onInspect?: (runId: string) => void;
  readonly onAsk?: (text: string) => void;
  readonly rating: Rating | null;
  readonly submitFeedback?: FeedbackControls['submit'];
  readonly retractFeedback?: FeedbackControls['retract'];
}

export const RunRow = memo(function RunRow({
  turn,
  run,
  questions,
  live,
  onInspect,
  rating,
  submitFeedback,
  retractFeedback,
  ...rest
}: RunRowProps) {
  const own = useMemo(
    () => questions.filter((question) => question.runId === run.runId),
    [questions, run.runId],
  );
  return (
    <div data-chat-turn={turn}>
      <AssistantTurn
        {...rest}
        run={run}
        questions={own}
        liveText={live?.text}
        liveTools={live?.tools}
        liveReasoning={live?.reasoning}
        onInspect={onInspect ? () => onInspect(run.runId) : undefined}
        feedback={rating}
        onFeedback={submitFeedback ? (input) => submitFeedback(run.runId, input) : undefined}
        onRetract={retractFeedback ? () => retractFeedback(run.runId) : undefined}
      />
    </div>
  );
});
