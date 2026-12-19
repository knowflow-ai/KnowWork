/**
 * 运行环境：macOS（键位写 ⌘⌥⇧，别处写 Ctrl、Alt、Shift）；桌面端（Electron 里）。官方的快捷键桌面端与网页端默认键位不同
 * （网页上 ⌘N、⌘B、⌘K 这些被浏览器占着，官方网页端多按一个 ⌥），桌面端两种都认。
 */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const IS_DESKTOP = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);

/** 键位写成一段文字（悬停提示里）：macOS 连写（⌥⌘B），别处用加号连（Ctrl+Alt+B） */
export const shortcutText = (keys: readonly string[]) => (IS_MAC ? keys.join('') : keys.join('+'));
