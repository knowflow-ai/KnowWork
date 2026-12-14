/** 通用格式化。 */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function truncate(text: string, limit: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > limit ? `${single.slice(0, limit)}…` : single;
}

/** 工具参数 JSON 的一行摘要：优先取路径、地址、查询这类能说明目标的字段。 */
export function describeArguments(raw: string, limit = 80): string {
  if (!raw.trim()) return '';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const preferred = ['path', 'file', 'url', 'query', 'command', 'target', 'name'];
      const key = preferred.find((k) => typeof record[k] === 'string') ?? Object.keys(record)[0];
      if (key !== undefined) {
        const value = record[key];
        return truncate(`${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`, limit);
      }
      return '';
    }
    return truncate(String(parsed), limit);
  } catch {
    return truncate(raw, limit);
  }
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** ISO 时间 → 本地「2026-10-19 08:30」；空值或解析不了显示「—」。 */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/**
 * 列表里的时间写成相对的（2026-12-12 设计稿）：刚刚、N 分钟前、今天 08:05、昨天 20:43、N 天前（一周内），
 * 再早的今年写「11-25」，往年写「2025-12-09」。完整时间放悬停（ui/RelativeTime）。将来的时间（时钟差）按今天写。
 * now 由调用方给（渲染时不读时钟）。
 */
export function formatRelative(iso: string | null | undefined, now: Date): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const ago = now.getTime() - date.getTime();
  if (ago >= 0 && ago < 60_000) return '刚刚';
  if (ago >= 0 && ago < 60 * 60_000) return `${Math.floor(ago / 60_000)} 分钟前`;
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (days <= 0) return `今天 ${clock}`;
  if (days === 1) return `昨天 ${clock}`;
  if (days < 7) return `${days} 天前`;
  const day = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()}-${day}`;
}

/** 大数写短（表格里的 Token 数）：一万以上写「6.6 万」「138 万」，以下照写 */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Math.abs(value) < 10_000) return String(value);
  const wan = value / 10_000;
  return `${wan >= 100 ? Math.round(wan) : Number(wan.toFixed(1))} 万`;
}
