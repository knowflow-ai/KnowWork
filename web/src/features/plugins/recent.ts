/**
 * 插件最近在哪段对话里打开过界面（按插件记一段，存在这台浏览器里，只是省事用的：清了、换了设备就新建一段）。
 * 插件页的「打开」先回到那段对话（还在、还能用这个插件时），省得每点一次就多一段只开过界面的空对话。
 */
const KEY = 'kw:plugin-conversations';
const MAX = 50;

function read(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '{}');
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

export function rememberPluginConversation(pluginId: string, conversationId: string): void {
  try {
    // 新记的排最后，超了丢最早的
    const others = Object.entries(read()).filter(([key]) => key !== pluginId);
    const entries = [...others, [pluginId, conversationId] as const].slice(-MAX);
    window.localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // 存不了（隐私模式、存储被禁）就不记，下次新建一段
  }
}

export function recentPluginConversation(pluginId: string): string | undefined {
  return read()[pluginId];
}
