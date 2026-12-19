/**
 * 左栏的快捷键，照官方默认键位（dsh-client-ui-workspace 0.2.3-alpha.4 的 shortcuts.ts；桌面端两种都认）：
 * 搜索网页 ⌥⌘K、桌面端 ⌘K（展开区头的搜索框，侧栏收起时先展开）；重命名 ⌥⌘G；归档网页 ⌥⌘A、桌面端 ⇧⌘A；
 * 标已读或未读 ⇧⌘U。后三个作用在当前打开的对话上。Windows、Linux 上 ⌘ 换成 Ctrl、⌥ 换成 Alt。
 * 菜单项旁显示的键位见 sessionMenu.tsx 的 SIDEBAR_SHORTCUTS。
 */
import { IS_DESKTOP } from '../../ui/platform';

const primary = (event: KeyboardEvent) => event.metaKey || event.ctrlKey;
// ⌥ 加字母时 event.key 是变出来的字符（⌥G 是 ©），按物理键位认
const keyOf = (event: KeyboardEvent) => event.code.replace(/^Key/, '').toLowerCase();

export type SessionShortcut = 'search' | 'rename' | 'archive' | 'toggleRead';

export function sessionShortcutOf(event: KeyboardEvent): SessionShortcut | undefined {
  if (!primary(event)) return undefined;
  const key = keyOf(event);
  if (!event.shiftKey && key === 'k' && (event.altKey || IS_DESKTOP)) return 'search';
  if (event.altKey && !event.shiftKey && key === 'g') return 'rename';
  if (key === 'a' && ((event.altKey && !event.shiftKey) || (IS_DESKTOP && event.shiftKey && !event.altKey))) {
    return 'archive';
  }
  if (event.shiftKey && !event.altKey && key === 'u') return 'toggleRead';
  return undefined;
}
