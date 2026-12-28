/**
 * 日志里还在跑的工作，执行的一方那里是不是真的还在：宿主崩了重开，后台任务已经没了、日志里却没有结束记录，不核对会一直
 * 显示在跑。有在跑的时才问，在跑的变了、每隔一会儿、回到页面时重新问；问不到就照日志显示。
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { runningWork, shownWork } from './events/work';
import type { WorkView } from './events/types';
import type { WorkActions } from './sources';

const RECHECK_MS = 15_000;

export function useLiveWork(
  sourceId: string,
  conversationId: string,
  work: readonly WorkView[],
  actions: WorkActions | undefined,
): readonly WorkView[] {
  const asked = useMemo(() => runningWork(work).map((item) => `${item.id}@${item.startedAt ?? 0}`), [work]);
  const query = useQuery({
    queryKey: ['live-work', sourceId, conversationId, asked],
    queryFn: async () => ({ asked, live: actions ? await actions.running(conversationId) : [] }),
    enabled: actions !== undefined && asked.length > 0,
    placeholderData: keepPreviousData,
    refetchInterval: RECHECK_MS,
    refetchOnWindowFocus: true,
    staleTime: 0,
    retry: false,
  });
  const { data, isPending } = query;
  return useMemo(() => {
    if (actions === undefined) return shownWork(work, new Set());
    // 第一次还没问到：先不显示，免得打开旧对话时闪一下早就没了的
    if (isPending) return [];
    const ended = runningWork(work).filter(
      (item) => data?.asked.includes(`${item.id}@${item.startedAt ?? 0}`) && !data.live.includes(item.id),
    );
    return shownWork(work, new Set(ended.map((item) => item.id)));
  }, [actions, data, isPending, work]);
}
