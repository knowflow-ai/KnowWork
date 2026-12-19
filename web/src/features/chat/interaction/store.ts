/**
 * 输入框位置上待交互的本页状态（按对话分）：
 * - hidden：用户收起的提问（官方卡片右上角关闭，不算回答）；从对话里那次提问的「等待你回答」行重新打开；
 * - attempts：提问提交失败的次数，卡片按它重新挂载，回到可提交（草稿在官方草稿 store 里，不丢）。
 */
import { create } from 'zustand';

interface InteractionState {
  readonly hidden: Readonly<Record<string, readonly string[]>>;
  readonly attempts: Readonly<Record<string, number>>;
  readonly hide: (conversationId: string, questionId: string) => void;
  readonly reveal: (conversationId: string, questionId: string) => void;
  readonly retry: (questionId: string) => void;
}

const without = (ids: readonly string[] | undefined, id: string) => (ids ?? []).filter((item) => item !== id);

export const useInteractionStore = create<InteractionState>((set) => ({
  hidden: {},
  attempts: {},
  hide: (conversationId, questionId) =>
    set((state) => ({
      hidden: {
        ...state.hidden,
        [conversationId]: [...without(state.hidden[conversationId], questionId), questionId],
      },
    })),
  reveal: (conversationId, questionId) =>
    set((state) => ({
      hidden: { ...state.hidden, [conversationId]: without(state.hidden[conversationId], questionId) },
    })),
  retry: (questionId) =>
    set((state) => ({
      attempts: { ...state.attempts, [questionId]: (state.attempts[questionId] ?? 0) + 1 },
    })),
}));

const NONE: readonly string[] = [];

/** 这段对话收起了哪些提问 */
export function useHiddenQuestions(conversationId: string): readonly string[] {
  return useInteractionStore((state) => state.hidden[conversationId] ?? NONE);
}
