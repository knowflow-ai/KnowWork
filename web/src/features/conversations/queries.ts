/** 会话列表（分页、置顶）与改名、删除。 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ASSISTANT_PRESET,
  deleteConversation,
  listConversations,
  listConversationsByPreset,
  markConversationRead,
  markConversationUnread,
  renameConversation,
  type ConversationSummary,
} from '../../api/conversations';

export const CONVERSATIONS_KEY = ['conversations'] as const;

/**
 * 侧栏会话状态要跟着变：有对话在跑（含停下来等人的）时隔几秒再取一次列表，都停了就不再取。
 * 只看着当前这段对话时列表也会在一轮结束时刷新（ConversationView），这里管的是切走以后还在跑的那几段。
 */
const ACTIVE_REFRESH_MS = 5000;
const anyRunning = (items: readonly ConversationSummary[] | undefined) =>
  (items ?? []).some((item) => item.running);

export function useConversationList() {
  return useInfiniteQuery({
    queryKey: CONVERSATIONS_KEY,
    queryFn: ({ pageParam }) => listConversations(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next ?? undefined,
    refetchInterval: (query) =>
      anyRunning(query.state.data?.pages.flatMap((page) => page.items)) ? ACTIVE_REFRESH_MS : false,
  });
}

/** 置顶的对话：个人助理的（挂在 CONVERSATIONS_KEY 下，列表刷新时一起刷新） */
export function usePinnedConversations() {
  return useQuery({
    queryKey: [...CONVERSATIONS_KEY, 'pinned'],
    queryFn: () => listConversationsByPreset(ASSISTANT_PRESET),
    refetchInterval: (query) => (anyRunning(query.state.data) ? ACTIVE_REFRESH_MS : false),
  });
}

/** 行菜单里标已读、标未读 */
export function useMarkConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, unread }: { readonly id: string; readonly unread: boolean }) =>
      unread ? markConversationUnread(id) : markConversationRead(id),
    onSuccess: () => client.invalidateQueries({ queryKey: CONVERSATIONS_KEY }),
  });
}

/** 拍平各页并按 id 去重（翻页期间有会话更新时，同一会话可能出现在两页）。 */
export function flattenPages(
  pages: readonly { readonly items: readonly ConversationSummary[] }[] | undefined,
) {
  const seen = new Set<string>();
  return (pages ?? []).flatMap((page) =>
    page.items.filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    }),
  );
}

export function useRenameConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title }: { readonly id: string; readonly title: string }) =>
      renameConversation(id, title),
    onSuccess: () => client.invalidateQueries({ queryKey: CONVERSATIONS_KEY }),
  });
}

export function useDeleteConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteConversation(id),
    onSuccess: () => client.invalidateQueries({ queryKey: CONVERSATIONS_KEY }),
  });
}
