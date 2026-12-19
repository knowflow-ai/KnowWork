/**
 * 左栏的对话数据，分页取（官方会话区的数据是宿主给的整份列表，平铺视图全部画出来、分组视图按水位线先露 5 条；
 * 我们的对话在业务服务上，可能成千上万，2026-12-17 用户指出不该一口气全取）：先取一页，列表滚到底（或一页填不满
 * 左栏）时再取下一页（RecentSessions 里的 loadMore）。再并上置顶的（不论多久没动都要在置顶区）。
 * 归档筛选不是「隐藏已归档」时连已归档的一起取（官方按 archivedSessionIds 自己筛）。
 * 有对话在跑（含停下来等人的）时每隔几秒刷新一次已取的那几页，状态跟着变；都停了就不再刷新。
 */
import { useCallback, useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  listConversations,
  listPinnedConversations,
  type ConversationSummary,
} from '../../api/conversations';
import { CONVERSATIONS_KEY } from '../conversations/queries';
import { mergeConversations } from './sessionModel';

const PAGE = 50;
const ACTIVE_REFRESH_MS = 5000;
const anyRunning = (items: readonly ConversationSummary[] | undefined) =>
  (items ?? []).some((item) => item.running);

export function useSidebarSessions(includeArchived: boolean) {
  const archived = includeArchived ? 'all' : 'hide';
  const pages = useInfiniteQuery({
    queryKey: [...CONVERSATIONS_KEY, 'sidebar', archived],
    queryFn: ({ pageParam }) => listConversations(pageParam, { limit: PAGE, archived }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next ?? undefined,
    refetchInterval: (query) =>
      anyRunning(query.state.data?.pages.flatMap((page) => page.items)) ? ACTIVE_REFRESH_MS : false,
  });
  const pinned = useQuery({
    queryKey: [...CONVERSATIONS_KEY, 'pinned-list'],
    queryFn: listPinnedConversations,
    refetchInterval: (query) => (anyRunning(query.state.data) ? ACTIVE_REFRESH_MS : false),
  });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = pages;
  // 取下一页：已经在取、没有下一页时什么都不做
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const items = useMemo(
    () => mergeConversations(...(pages.data?.pages.map((page) => page.items) ?? []), pinned.data ?? []),
    [pages.data, pinned.data],
  );
  return { items, loading: pages.isPending, failed: pages.isError, hasMore: hasNextPage, loadMore };
}
