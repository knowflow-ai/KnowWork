/**
 * 列表里的相对时间（utils/format 的 formatRelative）：「昨天 20:43」「3 天前」，悬停看完整的「2026-12-11 20:43」。
 * 每分钟走一次（「刚刚」「N 分钟前」会变），时钟只在挂载和定时器里读，渲染时不读。
 */
import { useEffect, useState } from 'react';
import { formatDateTime, formatRelative } from '../utils/format';

function useMinute(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export function RelativeTime({ iso }: { readonly iso: string | null | undefined }) {
  const now = useMinute();
  if (!iso) return <span>—</span>;
  return (
    <time dateTime={iso} title={formatDateTime(iso)}>
      {formatRelative(iso, now)}
    </time>
  );
}
