/**
 * 对话里一次提问留下的样子（卡片本身在输入框的位置，ComposerSeat）：
 * - 答完了：官方答卷气泡 QuestionReplyBubble（@deepseek-ai/dsh-client-ui-user-questions 0.2.3-alpha.4），右对齐、逐题写
 *   题型、问题与回答，跳过的写「已跳过」，带时间与复制；
 * - 还在等：一行「等待你回答」；卡片被收起了，这一行上能重新打开（官方是从工具调用行重新打开）；
 * - 结束了没答上（超时、取消、运行时重启、本页提交时已结束）：一行说明，回答请在输入框里直接说。
 */
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { QuestionReplyBubble } from '@deepseek-ai/dsh-client-ui-user-questions/src/client/QuestionReplyView.tsx';
import type { QuestionView } from '../events/types';
import { useInteractionScope } from './context';
import { questionT } from './wording';
import { useHiddenQuestions, useInteractionStore } from './store';

const CLOSED_TEXT: Record<NonNullable<QuestionView['closedReason']>, string> = {
  timeout: '等待超时，这个问题已失效',
  cancelled: '这个问题已失效',
  interrupted: '运行时重启过，这个问题没等到回答，请在输入框里直接回复',
  expired: '这个问题已经结束，请在输入框里直接回复',
};

type BubbleProps = Parameters<typeof QuestionReplyBubble>[0];

function AnsweredQuestion({ question }: { readonly question: QuestionView }) {
  const data = {
    callId: question.id,
    outcome: 'answered' as const,
    questions: question.questions.map((item) => ({
      id: item.id,
      question: item.question,
      ...(item.header ? { header: item.header } : {}),
    })),
    answers: question.answers ?? [],
    text: '',
    time: question.answeredAt ?? question.askedAt ?? 0,
  };
  return <QuestionReplyBubble {...({ data, t: questionT } as unknown as BubbleProps)} />;
}

function WaitingQuestion({ question }: { readonly question: QuestionView }) {
  const scope = useInteractionScope();
  const hidden = useHiddenQuestions(scope?.conversationId ?? '');
  const reveal = useInteractionStore((state) => state.reveal);
  const count = question.questions.length;
  const canReveal = scope !== null && scope.interactive && hidden.includes(question.id);
  return (
    <div className="kw-question-waiting" role="status">
      <span>
        {question.continued
          ? '智能体先继续做别的了，你回答后会接着处理'
          : `等待你回答${count > 1 ? ` ${count} 个问题` : ''}`}
      </span>
      {canReveal ? (
        <Button
          color="secondary"
          variant="ghost"
          size="sm"
          onClick={() => reveal(scope.conversationId, question.id)}
        >
          查看问题
        </Button>
      ) : null}
    </div>
  );
}

export function QuestionInStream({ question }: { readonly question: QuestionView }) {
  if (question.status === 'answered') return <AnsweredQuestion question={question} />;
  if (question.status === 'closed') {
    return <div className="kw-question-waiting">{CLOSED_TEXT[question.closedReason ?? 'cancelled']}</div>;
  }
  return <WaitingQuestion question={question} />;
}
