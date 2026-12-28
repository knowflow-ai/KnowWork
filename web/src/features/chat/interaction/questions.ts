/**
 * 待答的提问 → 官方提问卡片要的 PendingQuestion（@deepseek-ai/dsh-client-ui-user-questions 0.4.0-rc.1 contract/slots.ts）。
 * 官方由远程事件（user-questions/request）建它、接上宿主的等待；我们的题来自业务服务的对话状态（state.questions），
 * 作答走业务服务的作答接口，两条官方通道都接到它上面：
 * - 前台还在等（open）：官方「瀑布」通道。提交后卡片保持「提交中」、草稿留着，直到对话状态里这题结束才关掉（官方同样
 *   等会话投影关卡片）；提交失败时卡片按原草稿重新挂载，再提交一次；
 * - 模型已先继续（continued）：官方「远程作答」通道，提交成功后官方自己收起卡片。
 * 倒计时（2026-12-18 起）：限时的题由执行的一方报剩余时长（宿主按官方截止时间算，见 sources.ts 的 QuestionCountdown），
 * 以截止时间接上瀑布通道，官方卡片自己倒数、聚焦与填写时冻结、「慢慢回答」时停下；页面开着期间每 15 秒续约认领，执行的
 * 一方照官方「有客户端认领就不自己到期」；官方倒数到零时在瀑布上 reject('ASK_TIMED_OUT')，这里报给执行的一方结束前台等待。
 * 不给倒计时的来源（本机对话是官方 legacy 模式）、不限时的题照旧按不限时显示。
 * 题在本页提交之前就结束的（停止了回答、别处答了）：照官方以 withdrawn 摘掉瀑布，已经选好填好的由官方卡片退回输入框
 * （QuestionSeat 的 appendToDraft），不跟着卡片一起没了。
 * 每题一个对象，按对话缓存（卡片的草稿、收起状态按它的 key 记）；题结束（答了、关了、不在了）时 close()，官方据此清草稿。
 */
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { PendingQuestion } from '@deepseek-ai/dsh-client-ui-user-questions/src/client/contract/slots.ts';
import type { QuestionAnswer } from '../../../api/conversations';
import type { QuestionCountdown } from '../sources';
import type { QuestionView } from '../events/types';
import { useInteractionStore } from './store';

export { PendingQuestion };

type Answer = (questionId: string, answers: readonly QuestionAnswer[]) => Promise<boolean>;
interface OfficialAnswer {
  readonly answers: readonly QuestionAnswer[];
}
interface Waterfall {
  readonly deadline: number | undefined;
  resolve(answer: OfficialAnswer): void;
  reject(code: string): void;
  delegate(): void;
}

/** 本页提交了、还没失败的题：它结束是因为答上了，不用退回 */
const submitted = new WeakSet<PendingQuestion>();

const cache = new Map<string, Map<string, PendingQuestion>>();
const waterfalls = new WeakMap<PendingQuestion, Waterfall>();
const answerers = new Map<string, Answer>();
const countdowns = new Map<string, QuestionCountdown>();
/**
 * 取过剩余时长的题（每题只取一次）；还不知道限不限时的题（建卡片时同步标上，问到了去掉）；按截止时间接上了倒计时的题
 * （续约只给它们）。卡片在还不知道时不抢焦点（QuestionSeat）：官方对限时的题不自动聚焦，一聚焦就冻结倒计时。
 */
const asked = new WeakSet<PendingQuestion>();
const resolving = new WeakSet<PendingQuestion>();
const timed = new WeakSet<PendingQuestion>();
const timingListeners = new Set<() => void>();

/** 这题还在问执行的一方限不限时 */
export const awaitingTiming = (pending: PendingQuestion): boolean => resolving.has(pending);

/** 问到限不限时时通知（卡片据此补上默认聚焦） */
export function onTimingSettled(listener: () => void): () => void {
  timingListeners.add(listener);
  return () => {
    timingListeners.delete(listener);
  };
}

function settleTiming(pendings: readonly PendingQuestion[]): void {
  for (const pending of pendings) resolving.delete(pending);
  for (const listener of timingListeners) listener();
}
/** 续约认领的间隔：执行的一方 45 秒没收到就当页面走了（宿主 question-broker.mjs 的 LEASE_MS） */
const HOLD_MS = 15_000;

function questionsOf(conversationId: string): Map<string, PendingQuestion> {
  const known = cache.get(conversationId);
  if (known !== undefined) return known;
  const created = new Map<string, PendingQuestion>();
  cache.set(conversationId, created);
  return created;
}

/** 我们的题目与官方 ask_user_question 的结构一样，只是可选字段不写空值 */
function itemsOf(view: QuestionView) {
  return view.questions.map((item) => ({
    id: item.id,
    question: item.question,
    ...(item.header ? { header: item.header } : {}),
    ...(item.detail ? { detail: item.detail } : {}),
    options: item.options.map((option) => ({
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
    })),
    multiSelect: item.multiSelect,
  }));
}

async function submit(conversationId: string, questionId: string, answers: readonly QuestionAnswer[]) {
  const answer = answerers.get(conversationId);
  return answer === undefined ? false : answer(questionId, answers);
}

/**
 * 接上这题此刻该用的通道：还在前台等用瀑布（deadline 是本机时钟的截止时间，不限时的不给），模型已先继续用远程作答。
 * 拿到截止时间后再调一次，换成带截止时间的瀑布。
 */
function arm(conversationId: string, view: QuestionView, pending: PendingQuestion, deadline?: number): void {
  const previous = waterfalls.get(pending);
  if (previous !== undefined) pending.detachWaterfall(previous as never);
  waterfalls.delete(pending);
  if (view.continued) {
    timed.delete(pending);
    pending.setState('continued');
    pending.attachRpc({ answer: (answer) => submit(conversationId, view.id, answer.answers) });
    return;
  }
  const waterfall: Waterfall = {
    deadline,
    resolve: (answer) => {
      submitted.add(pending);
      void submit(conversationId, view.id, answer.answers).then((ok) => {
        if (ok) return;
        submitted.delete(pending);
        useInteractionStore.getState().retry(view.id);
      });
    },
    // 官方倒数到零（PendingQuestion.timeout）：报给执行的一方，它以 ASK_TIMED_OUT 结束前台等待，模型先继续；题已经结束
    // （404）不用管，对话状态会把它收起。收起卡片是「隐藏」不是取消（有工具调用编号的题官方都这样），不会到这里
    reject: (code) => {
      if (code !== 'ASK_TIMED_OUT') return;
      void countdowns
        .get(conversationId)
        ?.timeout(conversationId, view.id)
        .catch(() => undefined);
    },
    delegate: () => undefined,
  };
  waterfalls.set(pending, waterfall);
  pending.attachWaterfall(waterfall as never);
}

function create(conversationId: string, view: QuestionView, countdown: boolean): PendingQuestion {
  const known = questionsOf(conversationId);
  const pending = new PendingQuestion(conversationId as never, itemsOf(view) as never, view.id as never, () =>
    [...known.values()].map((item) => item.key),
  );
  pending.attachSeat({ hide: () => useInteractionStore.getState().hide(conversationId, view.id) });
  arm(conversationId, view, pending);
  if (countdown && !view.continued) resolving.add(pending);
  known.set(view.id, pending);
  return pending;
}

/**
 * 这段对话待答的提问（按提问先后），每题一个官方 PendingQuestion。answer 是对话页的作答（成功回 true，失败自己提示）；
 * countdown 是执行的一方给的倒计时（不给就按不限时显示）。
 */
export function usePendingQuestions(
  conversationId: string,
  questions: readonly QuestionView[],
  answer: Answer,
  countdown?: QuestionCountdown,
): readonly { readonly view: QuestionView; readonly pending: PendingQuestion }[] {
  useEffect(() => {
    answerers.set(conversationId, answer);
    return () => {
      if (answerers.get(conversationId) === answer) answerers.delete(conversationId);
    };
  }, [conversationId, answer]);
  useEffect(() => {
    if (countdown === undefined) return;
    countdowns.set(conversationId, countdown);
    return () => {
      if (countdowns.get(conversationId) === countdown) countdowns.delete(conversationId);
    };
  }, [conversationId, countdown]);
  // 接上倒计时以后要重排续约
  const [armed, setArmed] = useState(0);
  const open = useMemo(() => questions.filter((question) => question.status === 'pending'), [questions]);
  const live = useMemo(
    () =>
      open.map((view) => ({
        view,
        pending:
          questionsOf(conversationId).get(view.id) ?? create(conversationId, view, countdown !== undefined),
      })),
    [conversationId, open, countdown],
  );
  // 布局阶段就收尾：卡片卸载时（被动副作用的清理）官方要已经看到「结束了、是被撤回的」，才会把草稿退回输入框
  useLayoutEffect(() => {
    const known = questionsOf(conversationId);
    for (const { view, pending } of live) {
      // 前台等待结束、模型先继续了：换成远程作答通道
      if (view.continued && pending.snapshot().state !== 'continued') arm(conversationId, view, pending);
    }
    const still = new Set(live.map(({ view }) => view.id));
    for (const [id, pending] of known) {
      if (still.has(id)) continue;
      const waterfall = waterfalls.get(pending);
      const unanswered = questions.some((view) => view.id === id && view.status === 'closed');
      if (waterfall !== undefined && (unanswered || !submitted.has(pending)))
        pending.detachWaterfall(waterfall as never, true);
      pending.close();
      known.delete(id);
      useInteractionStore.getState().reveal(conversationId, id);
    }
  }, [conversationId, live, questions]);
  // 前台还在等的新题：问执行的一方还剩多久，限时的接上官方倒计时（每题只问一次；问不到就按不限时显示）
  useEffect(() => {
    if (countdown === undefined) return;
    const fresh = live.filter(({ view, pending }) => !view.continued && !asked.has(pending));
    if (fresh.length === 0) return;
    for (const { pending } of fresh) asked.add(pending);
    void countdown.remaining(conversationId).then(
      (remaining) => {
        const now = Date.now();
        for (const { view, pending } of fresh) {
          const left = remaining.get(view.id);
          const card = pending.snapshot();
          if (left === undefined || card.closed || card.state === 'continued') continue;
          arm(conversationId, view, pending, now + left);
          timed.add(pending);
        }
        settleTiming(fresh.map(({ pending }) => pending));
        setArmed((count) => count + 1);
      },
      () => settleTiming(fresh.map(({ pending }) => pending)),
    );
  }, [conversationId, countdown, live]);
  // 页面开着限时的题：马上认领、之后每 15 秒续约，执行的一方照官方不自己到期；离开页面就停，过了租约它按原截止时间接着计
  useEffect(() => {
    if (countdown === undefined) return;
    const held = live
      .filter(({ view, pending }) => !view.continued && timed.has(pending))
      .map(({ view }) => view.id);
    if (held.length === 0) return;
    const renew = () => {
      for (const id of held) void countdown.hold(conversationId, id).catch(() => undefined);
    };
    renew();
    const timer = setInterval(renew, HOLD_MS);
    return () => clearInterval(timer);
  }, [conversationId, countdown, live, armed]);
  return live;
}
