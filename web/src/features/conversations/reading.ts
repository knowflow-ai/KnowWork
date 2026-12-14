/**
 * 打开着的对话标已读（侧栏的「没看过」，服务端 conversations/states.py）：照官方会话状态（dsh-client-ui-session-status）——
 * 主视图里打开着、看得见、窗口在前台时，看到的回答算看过。
 * - 切到这段对话时标一次（顺带清掉手动标的未读）；
 * - 看着它结束了新的一轮，或窗口回到前台时有比上次标过的更新的一轮，再标一次；窗口在后台、页面看不见时不标；
 * - 手动标的未读，在这段对话里接着操作不会被清掉，要切走再切回来（同官方）。
 * 带上页面上看到的最近结束的轮次：结束那一行是服务端后台写的，可能还没落库。
 */
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { markConversationRead } from '../../api/conversations';
import { CONVERSATIONS_KEY } from './queries';

interface Marked {
  readonly id: string;
  readonly turn: number | undefined;
}

const looking = () => document.visibilityState === 'visible' && document.hasFocus();

export function useMarkRead(conversationId: string, endedTurn: number | undefined, enabled: boolean): void {
  const client = useQueryClient();
  const marked = useRef<Marked | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    const attempt = () => {
      if (!looking()) return;
      const last = marked.current;
      const switched = last?.id !== conversationId;
      const newer = endedTurn !== undefined && (last?.turn ?? -1) < endedTurn;
      if (!switched && !newer) return;
      marked.current = { id: conversationId, turn: endedTurn };
      void markConversationRead(conversationId, endedTurn).then(
        () => client.invalidateQueries({ queryKey: CONVERSATIONS_KEY }),
        () => undefined, // 标不上不打扰人：下次打开或结束一轮再标
      );
    };
    attempt();
    window.addEventListener('focus', attempt);
    document.addEventListener('visibilitychange', attempt);
    return () => {
      window.removeEventListener('focus', attempt);
      document.removeEventListener('visibilitychange', attempt);
    };
  }, [conversationId, endedTurn, enabled, client]);
}
