/**
 * 输入框上面的一行提示（2026-12-11 设计稿）：别的对话停下来在等你确认或回答时，写出是哪段，点了过去。
 * 数据就是侧栏的会话列表（同一个查询，有对话在跑时它自己会隔几秒刷新），不另取。当前这段在等的不提示（卡片就在眼前）。
 */
import { Link } from 'react-router';
import { flattenPages, useConversationList, usePinnedConversations } from './queries';

const WHAT = { approval: '确认', input: '回答' } as const;

export function WaitingElsewhere({ currentId }: { readonly currentId: string }) {
  const list = useConversationList();
  const pinned = usePinnedConversations();
  const other = [...(pinned.data ?? []), ...flattenPages(list.data?.pages)].find(
    (item) => item.waiting !== null && item.id !== currentId,
  );
  if (!other?.waiting) return null;
  return (
    <Link className="kw-waiting-elsewhere" to={`/chat/${encodeURIComponent(other.id)}`}>
      <span className="kw-waiting-elsewhere-dot" aria-hidden />
      <span className="kw-ellipsis">
        另一段对话「{other.title || '未命名对话'}」在等你{WHAT[other.waiting]}
      </span>
      <span className="kw-waiting-elsewhere-go">去看看</span>
    </Link>
  );
}
