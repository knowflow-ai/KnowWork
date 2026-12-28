/**
 * 输入框位置上的提问卡片：直接用官方 QuestionComposer（@deepseek-ai/dsh-client-ui-user-questions 0.4.0-rc.1），
 * 一题一页、推荐项预选、单选点了进下一题、Enter 提交、跳过、收起、草稿（官方草稿 store 自己存浏览器）都是官方的。
 * 这里只接线（照官方入口 apply 里登记 conversation.composer 那一项）：每段对话一份草稿 store、按 key 取卡片快照的钩子、文案。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { QuestionComposer } from '@deepseek-ai/dsh-client-ui-user-questions/src/client/QuestionComposer.tsx';
import { createQuestionDraftStore } from '@deepseek-ai/dsh-client-ui-user-questions/src/client/draft-store.ts';
import { bindStore } from '../../../official/store';
import { useComposerInbox } from '../editRequest';
import { confirmOption, focusDefault, moveWithin, pageOf, turnPage } from './optionKeys';
import { awaitingTiming, onTimingSettled, type PendingQuestion } from './questions';
import { useInteractionStore } from './store';
import { questionT } from './wording';

const drafts = createQuestionDraftStore();
const draftStores = new Map<string, ReturnType<typeof bindStore>>();
function draftsOf(conversationId: string) {
  const known = draftStores.get(conversationId);
  if (known !== undefined) return known;
  const bound = bindStore(drafts as never, conversationId);
  draftStores.set(conversationId, bound);
  return bound;
}

/** 官方的按 key 取卡片快照的钩子（keyedHooks.questionCard）：只有这张卡片的 key 有值 */
function cardHook(pending: PendingQuestion) {
  return function useQuestionCard<R>(key: string, select: (snapshot: unknown) => R): R {
    return useSyncExternalStore(pending.subscribe, () =>
      select(key === pending.key ? pending.getSnapshot() : undefined),
    );
  };
}

type ComposerProps = Parameters<typeof QuestionComposer>[0];

export function QuestionSeat({
  conversationId,
  pending,
}: {
  readonly conversationId: string;
  readonly pending: PendingQuestion;
}) {
  const store = draftsOf(conversationId);
  const useQuestionCard = useMemo(() => cardHook(pending), [pending]);
  // 提交失败时按次数重新挂载：回到可提交，草稿还在草稿 store 里
  const attempt = useInteractionStore((state) => state.attempts[String(pending.callId)] ?? 0);
  // 键盘（optionKeys.ts）：翻到哪一题都先停在默认项上；页面上没有焦点时按上下键也落回卡片
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = card.current;
    if (root === null) return undefined;
    // 对话里、被藏起来的输入框里的焦点可以接过来；右侧工作区、对话框里正在用的不抢
    const owned = (element: Element) =>
      element.closest('.kw-composer-fallback, .kw-chat-scroll, .kw-question-waiting') !== null;
    let page = '';
    // 限时的题照官方不抢焦点（官方只给没有倒计时的题自动聚焦，焦点一进作答区倒计时就冻结）：还在问限不限时、倒计时
    // 正走着时先不聚焦，问到是不限时的、或用户已经在答（倒计时冻结了）再照常停在默认项上
    const quiet = () => awaitingTiming(pending) || pending.snapshot().countdown?.running === true;
    const settle = () => {
      const next = pageOf(root);
      if (next === page || quiet()) return;
      page = next;
      focusDefault(root, owned);
    };
    settle();
    const stopTiming = onTimingSettled(settle);
    const observer = new MutationObserver(settle);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-labelledby'],
    });
    const onKey = (event: KeyboardEvent) => {
      const active = document.activeElement;
      if (active !== null && active !== document.body) return;
      if (moveWithin(root, event) || turnPage(root, event)) event.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      stopTiming();
      observer.disconnect();
      document.removeEventListener('keydown', onKey);
    };
  }, [pending]);
  const props = {
    matched: pending,
    t: questionT,
    useStore: store.useStore,
    actions: store.actions,
    useQuestionCard,
    renderSlot: () => null,
    // 题没等到提交就结束了：选好填好的接在输入框草稿后面，等用户自己发
    appendToDraft: (text: string) => {
      useComposerInbox.getState().offer(conversationId, text, false);
      return true;
    },
  };
  return (
    <div
      ref={card}
      className="kw-question-seat"
      // 捕获阶段：Enter 停在选项上时先于官方（官方是提交整组）
      onKeyDownCapture={(event) => {
        const root = card.current;
        if (root === null) return;
        const key = event.nativeEvent;
        if (moveWithin(root, key) || turnPage(root, key) || confirmOption(root, key)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <QuestionComposer key={`${pending.key}:${attempt}`} {...(props as unknown as ComposerProps)} />
    </div>
  );
}
