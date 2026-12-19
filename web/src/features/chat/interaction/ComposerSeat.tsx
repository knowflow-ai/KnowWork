/**
 * 输入框的位置（照官方 dsh-client-ui-conversation 的 conversation.composer 选择链）：这段对话有等用户回应的待交互时，
 * 按官方规则选出一个（elect.ts）接管这个位置——提问是官方提问卡片，审批是官方审批卡片；没有时就是默认输入框。
 * 接管时默认输入框（连同它上方的目标条等）照官方 overlay 的做法隐藏但不卸载，草稿、附件、状态都还在，卡片结束就回来。
 * 只能看的对话（这里不能继续）不接管：作答不了。
 */
import type { ReactNode } from 'react';
import type { QuestionAnswer } from '../../../api/conversations';
import type { QuestionCountdown } from '../sources';
import type { ApprovalView, ChatState, StepView } from '../events/types';
import { ApprovalSeat } from './ApprovalSeat';
import { electPending, PRECEDENCE } from './elect';
import { usePendingQuestions, type PendingQuestion } from './questions';
import { QuestionSeat } from './QuestionSeat';
import { useHiddenQuestions } from './store';

type Entry =
  | { readonly kind: 'approval'; readonly precedence: number; readonly approval: ApprovalView }
  | { readonly kind: 'question'; readonly precedence: number; readonly pending: PendingQuestion };

/** 审批对应的那一步（扩展工具的审批明细要它的参数） */
function stepOf(state: ChatState, approval: ApprovalView): StepView | undefined {
  if (approval.callId === undefined) return undefined;
  const runs = approval.runId === undefined ? Object.values(state.runs) : [state.runs[approval.runId]];
  return runs.flatMap((run) => run?.steps ?? []).find((step) => step.callId === approval.callId);
}

export function ComposerSeat({
  conversationId,
  state,
  interactive,
  rememberable,
  onAnswer,
  countdown,
  decide,
  children,
}: {
  readonly conversationId: string;
  readonly state: ChatState;
  readonly interactive: boolean;
  readonly rememberable: boolean;
  /** 提问作答：成功回 true，失败自己提示后回 false */
  readonly onAnswer: (questionId: string, answers: readonly QuestionAnswer[]) => Promise<boolean>;
  /** 限时提问的倒计时（执行的一方给，见 sources.ts）；不给按不限时显示 */
  readonly countdown?: QuestionCountdown;
  /** 审批：失败时提示并抛出 */
  readonly decide: (approvalId: string, allow: boolean, remember: boolean) => Promise<void>;
  /** 默认输入框（连同上方的目标条） */
  readonly children: ReactNode;
}) {
  const questions = usePendingQuestions(conversationId, state.questions, onAnswer, countdown);
  const hidden = useHiddenQuestions(conversationId);
  const entries: Entry[] = [
    ...state.approvals
      .filter((approval) => approval.status === 'pending')
      .map((approval) => ({ kind: 'approval' as const, precedence: PRECEDENCE.approval, approval })),
    ...questions
      .filter(({ view }) => !hidden.includes(view.id))
      .map(({ pending }) => ({ kind: 'question' as const, precedence: PRECEDENCE[pending.kind], pending })),
  ];
  const elected = interactive ? electPending(entries) : undefined;
  return (
    <>
      <div className="kw-composer-fallback" style={elected === undefined ? undefined : { display: 'none' }}>
        {children}
      </div>
      {elected?.kind === 'question' ? (
        <div className="kw-composer-takeover" data-conversation-composer-overlay="">
          <QuestionSeat conversationId={conversationId} pending={elected.pending} />
        </div>
      ) : null}
      {elected?.kind === 'approval' ? (
        <div className="kw-composer-takeover" data-conversation-composer-overlay="">
          <ApprovalSeat
            approval={elected.approval}
            step={stepOf(state, elected.approval)}
            rememberable={rememberable}
            decide={decide}
          />
        </div>
      ) : null}
    </>
  );
}
