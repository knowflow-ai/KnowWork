/**
 * 右侧工作区的快捷键，照官方（@deepseek-ai/dsh-client-ui-sidebar-right 0.2.3-alpha.4 src/client/shortcuts.ts）网页端默认键位与
 * 判断：右侧栏 ⌘⇧B、分栏 ⌘\、全屏 ⌘⌥↵、关闭标签 ⌘⌥W（都作用在焦点所在的那一格；浮窗不能分栏、不能全屏），
 * 加我们的「文件」⌘⌥P（官方网页端也是，桌面端 ⌘P 和网页的打印冲突时浏览器优先）。Windows、Linux 上 ⌘ 换成 Ctrl。
 */
import { controller } from './pane';

const IS_MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
const primary = IS_MAC ? '⌘' : 'Ctrl';
const alt = IS_MAC ? '⌥' : 'Alt';
const shift = IS_MAC ? '⇧' : 'Shift';

const entry = (id: string, label: string, keys: readonly string[]) => ({
  id,
  label,
  keys,
  aliases: [],
  aria: undefined,
  binding: null,
  modified: false,
  conflicts: [],
  issue: null,
});

export const PANE_SHORTCUTS = [
  entry('sidebar.right.toggle', '右侧栏', [shift, primary, 'B']),
  entry('pane.split', '分栏', [primary, '\\']),
  entry('pane.fullscreen.toggle', '全屏', [alt, primary, '↵']),
  entry('page.close', '关闭标签', [alt, primary, 'W']),
  // 官方文件页的命令编号（开始页卡片按它显示快捷键）
  entry('workspace.files', '工作文件', [alt, primary, 'P']),
];

export type PaneShortcut = 'toggle' | 'split' | 'fullscreen' | 'close' | 'files';

export function paneShortcutOf(event: KeyboardEvent): PaneShortcut | undefined {
  if (!(event.metaKey || event.ctrlKey)) return undefined;
  const { code, altKey, shiftKey } = event;
  if (shiftKey && !altKey && code === 'KeyB') return 'toggle';
  if (!shiftKey && !altKey && code === 'Backslash') return 'split';
  if (altKey && !shiftKey && code === 'Enter') return 'fullscreen';
  if (altKey && !shiftKey && code === 'KeyW') return 'close';
  if (altKey && !shiftKey && code === 'KeyP') return 'files';
  return undefined;
}

/** 处理一个快捷键；处理了交回 true（调用方据此拦下浏览器默认行为） */
export function runPaneShortcut(shortcut: Exclude<PaneShortcut, 'files'>): boolean {
  if (shortcut === 'toggle') {
    const target = controller.commandTarget(null);
    if (target === undefined) return false;
    if (controller.isTargetCurrent(target)) controller.toggleExpanded();
    return true;
  }
  const target = controller.focusedTarget(document.activeElement);
  if (target === undefined) return false;
  if (shortcut === 'split') {
    if (controller.splitBlock(target) !== undefined) return false;
    controller.split(target.paneId);
    return true;
  }
  if (shortcut === 'fullscreen') {
    if (target.host === 'float') return false;
    controller.toggleFullscreen(target);
    return true;
  }
  if (!controller.canCloseTarget(target)) return false;
  controller.closeTarget(target);
  return true;
}
