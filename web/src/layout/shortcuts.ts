/**
 * 使用端外壳的快捷键，照官方默认键位（桌面端两种都认，同文件页的 ⌘P、⌥⌘P）：
 * - 收起或展开左栏：网页 ⌥⌘B，桌面端 ⌘B（dsh-client-ui-layout 0.2.3-alpha.4 的 sidebar.left.toggle）；窄屏时是开关抽屉；
 * - 新对话：网页 ⌥⌘N，桌面端 ⌘N（dsh-client-ui-workspace 的 session.new；网页上 ⌘N 是浏览器的新窗口）。
 * Windows、Linux 上 ⌘ 换成 Ctrl、⌥ 换成 Alt。按物理键位认（⌥ 加字母时 event.key 是变出来的字符）。
 */
import { IS_DESKTOP, IS_MAC, shortcutText } from '../ui/platform';

const primary = (event: KeyboardEvent) => event.metaKey || event.ctrlKey;

/** 主键加字母：网页要再按 ⌥，桌面端按不按都行 */
function officialChord(event: KeyboardEvent, code: string): boolean {
  if (!primary(event) || event.shiftKey || event.code !== code) return false;
  return event.altKey || IS_DESKTOP;
}

export const isSidebarShortcut = (event: KeyboardEvent) => officialChord(event, 'KeyB');
export const isNewChatShortcut = (event: KeyboardEvent) => officialChord(event, 'KeyN');

/** 一个键一格（官方 ShortcutKeys） */
const keysOf = (letter: string): readonly string[] =>
  IS_DESKTOP
    ? IS_MAC
      ? ['⌘', letter]
      : ['Ctrl', letter]
    : IS_MAC
      ? ['⌥', '⌘', letter]
      : ['Ctrl', 'Alt', letter];

/** 读屏念的键位（aria-keyshortcuts 的写法） */
const ariaOf = (letter: string) =>
  IS_DESKTOP
    ? IS_MAC
      ? `Meta+${letter}`
      : `Control+${letter}`
    : IS_MAC
      ? `Alt+Meta+${letter}`
      : `Control+Alt+${letter}`;

/** 新对话的键位（入口悬停或键盘聚焦时在右边显示）与读屏的写法 */
export const NEW_CHAT_KEYS = keysOf('N');
export const NEW_CHAT_ARIA = ariaOf('N');

/** 收起侧栏的键位文字（悬停提示里） */
export const SIDEBAR_SHORTCUT_TEXT = shortcutText(keysOf('B'));
