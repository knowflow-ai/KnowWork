/**
 * 旧版右栏的标签（键 kw.file-tabs.v1.<对话>，一份 { items, activeId, expanded }）第一次打开这段对话时搬进官方停靠面板，
 * 搬完删掉旧键。形状不对的整份不要。只搬一次：搬过的对话旧键已经没了。
 */
import { openFileIn, openPluginIn, openViewIn } from './pane';

const MAX_TABS = 50;
const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096;

export function migrateOldTabs(conversationId: string): void {
  const key = `kw.file-tabs.v1.${conversationId}`;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return;
  }
  if (raw === null) return;
  try {
    window.localStorage.removeItem(key);
    const value = JSON.parse(raw) as { items?: unknown };
    if (!Array.isArray(value.items)) return;
    for (const item of value.items.slice(0, MAX_TABS) as Record<string, unknown>[]) {
      if (isText(item.path)) openFileIn(conversationId, item.path);
      else if (isText(item.plugin) && isText(item.ui)) openPluginIn(conversationId, item.plugin, item.ui);
      else if (isText(item.pane) && isText(item.id) && isText(item.title))
        openViewIn(conversationId, item.pane, item.id, item.title);
    }
  } catch {
    // 坏数据整份不要
  }
}
