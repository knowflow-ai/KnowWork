/**
 * 左栏的搜索结果，整理成官方会话区要的一批批的样子（dsh-api-session-controller 0.4.0-rc.1 的 SessionSearchFrame：
 * 先给命中，最后一帧说完了）。业务服务一次把命中都给全，所以只有一批；分页由官方组件在这一批里自己分。
 */
import type { SessionSearchFrame } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { ConversationHit } from '../../api/conversations';

/** 查找词在摘要里的位置（不分大小写，连着的空白当一个，同业务服务的匹配），官方组件按它标亮 */
export function highlightsOf(
  snippet: string,
  query: string,
): readonly { readonly start: number; readonly end: number }[] {
  const text = query.trim().replace(/\s+/g, ' ');
  if (text === '') return [];
  const pattern = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  return [...snippet.matchAll(pattern)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export async function* searchFrames(
  search: () => Promise<readonly ConversationHit[]>,
  query: string,
  signal: AbortSignal,
): AsyncGenerator<SessionSearchFrame> {
  const hits = await search();
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  yield {
    type: 'matches',
    items: hits.map((hit) => ({
      sessionId: hit.id as unknown as SessionId,
      title: hit.title,
      field: hit.field,
      snippet: hit.snippet,
      highlights: highlightsOf(hit.snippet, query),
    })),
  };
  yield { type: 'done', hasMore: false, available: true, complete: true };
}
