/**
 * 对话流里提问那一处要知道的：这是哪段对话、这里能不能作答（能的话收起的提问可以从对话里重新打开）。
 * 对话页（ConversationView）给。
 */
import { createContext, useContext } from 'react';

export interface InteractionScope {
  readonly conversationId: string;
  /** 这里能继续这段对话（不是只能看）：待交互接管输入框，收起的提问能重新打开 */
  readonly interactive: boolean;
}

const InteractionContext = createContext<InteractionScope | null>(null);
export const InteractionProvider = InteractionContext.Provider;
export const useInteractionScope = () => useContext(InteractionContext);
