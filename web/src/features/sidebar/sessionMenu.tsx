/**
 * 左栏会话的右键菜单与「…」菜单（两处共用）：规则照官方（@deepseek-ai/dsh-client-ui-workspace 0.2.3-alpha.4
 * src/client/session-actions/context-menus.tsx 的 registerSessionMenus）：置顶（已归档的不给）、重命名、标已读或未读
 * （已归档的不给）、复制对话编号、归档或取消归档，顺序与分隔线同官方。不同于官方的：没有分叉；最后多一项「删除」
 * （官方没有删除，我们保留：放在菜单最后、要确认）。
 */
import { IS_DESKTOP, IS_MAC } from '../../ui/platform';
import type { ReactNode } from 'react';
import type { MenuAction } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/types.ts';
import {
  IconArchiveOutlineRegular,
  IconCopyOutlineRegular,
  IconEditOutlineRegular,
  IconMailReadOutlineRegular,
  IconMailUnreadOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconTrashOutlineRegular,
  IconUnarchiveOutlineRegular,
} from '../../official/primitives';
import { contextMenus, type ShortcutEntry } from '../../official/contextMenu';
import type { Translate } from '../../official/locale';
import type { ConversationSummary } from '../../api/conversations';
import type { SidebarWorkspacesItem } from '../../slots/registry';
import { useSidebarOverlays } from './overlays';
import type { SessionActions } from './useSessionActions';

/** 菜单项图标（同官方会话区登记的图标键） */
const ICONS: Readonly<Record<string, () => ReactNode>> = {
  'workspace.rename': () => <IconEditOutlineRegular />,
  'workspace.delete': () => <IconTrashOutlineRegular />,
  'workspace.pin': () => <IconPinOutlineRegular />,
  'workspace.unpin': () => <IconPinFillRegular />,
  'workspace.archive': () => <IconArchiveOutlineRegular />,
  'workspace.unarchive': () => <IconUnarchiveOutlineRegular />,
  'workspace.copy': () => <IconCopyOutlineRegular />,
  'workspace.markRead': () => <IconMailReadOutlineRegular />,
  'workspace.markUnread': () => <IconMailUnreadOutlineRegular />,
};

export const renderMenuIcon = (key: string): ReactNode => ICONS[key]?.() ?? null;

/**
 * 快捷键目录（菜单项旁显示键位）：照官方网页端的默认键位，
 * 按键的处理在 useSidebarShortcuts。
 */
export const SIDEBAR_SHORTCUTS: readonly ShortcutEntry[] = [
  {
    id: 'session.search',
    label: '搜索对话',
    keys: IS_DESKTOP
      ? IS_MAC
        ? ['⌘', 'K']
        : ['Ctrl', 'K']
      : IS_MAC
        ? ['⌥', '⌘', 'K']
        : ['Ctrl', 'Alt', 'K'],
  },
  { id: 'session.rename', label: '重命名', keys: IS_MAC ? ['⌥', '⌘', 'G'] : ['Ctrl', 'Alt', 'G'] },
  {
    id: 'session.archive',
    label: '归档对话',
    keys: IS_DESKTOP
      ? IS_MAC
        ? ['⇧', '⌘', 'A']
        : ['Ctrl', 'Shift', 'A']
      : IS_MAC
        ? ['⌥', '⌘', 'A']
        : ['Ctrl', 'Alt', 'A'],
  },
  {
    id: 'session.toggleRead',
    label: '标为已读或未读',
    keys: IS_MAC ? ['⇧', '⌘', 'U'] : ['Ctrl', 'Shift', 'U'],
  },
].map((entry) => ({
  ...entry,
  aliases: [],
  aria: undefined,
  binding: null,
  modified: false,
  conflicts: [],
  issue: null,
}));

/**
 * 登记会话菜单；lookup 取这段对话此刻的样子（菜单打开时才算，不跟着列表刷新重新登记）。返回撤销登记。
 */
export function registerSessionMenu(
  actions: SessionActions,
  lookup: (sessionId: string) => ConversationSummary | undefined,
  t: Translate,
): () => void {
  const items = (target: { readonly sessionId: string; readonly displayTitle: string }): MenuAction[] => {
    const item = lookup(target.sessionId);
    const archived = item?.archivedAt != null;
    const pinned = item?.pinnedAt != null;
    const unread = item?.unread === true;
    const id = target.sessionId;
    return [
      ...(archived
        ? []
        : [
            {
              id: 'pin',
              label: t(pinned ? 'menu.unpinSession' : 'menu.pinSession'),
              icon: { key: pinned ? 'workspace.unpin' : 'workspace.pin' },
              run: () => (pinned ? actions.unpinSession : actions.pinSession)(id),
            },
          ]),
      {
        id: 'rename',
        label: t('rename'),
        icon: { key: 'workspace.rename' },
        commandId: 'session.rename',
        run: () => actions.requestSessionRename(id, target.displayTitle),
      },
      ...(archived
        ? []
        : [
            {
              id: 'mark',
              label: t(unread ? 'menu.markRead' : 'menu.markUnread'),
              icon: { key: unread ? 'workspace.markRead' : 'workspace.markUnread' },
              commandId: 'session.toggleRead',
              run: () => actions.markSession(id, !unread),
            },
          ]),
      {
        id: 'copy',
        label: t('menu.sessionId'),
        icon: { key: 'workspace.copy' },
        separatorBefore: true,
        run: () => actions.copySessionId(id),
      },
      {
        id: 'archive',
        label: t(archived ? 'menu.unarchiveSession' : 'menu.archiveSession'),
        icon: { key: archived ? 'workspace.unarchive' : 'workspace.archive' },
        separatorBefore: true,
        afterContent: true,
        ...(archived ? {} : { commandId: 'session.archive' }),
        run: () =>
          archived ? actions.unarchiveSession(id) : actions.archiveSession(id, target.displayTitle),
      },
      {
        id: 'delete',
        label: '删除对话',
        icon: { key: 'workspace.delete' },
        danger: true,
        afterContent: true,
        run: () => actions.deleteSession(id, target.displayTitle),
      },
    ] as MenuAction[];
  };
  return contextMenus.register({ id: 'session.actions', target: 'session', order: 100, resolve: items });
}

/**
 * 工作区（桌面端的本机文件夹）的右键菜单与「…」菜单：照官方会话区 index.ts 登记的工作区菜单（重命名、删除工作区，删除只是
 * 从列表移除、文件夹与对话都保留），中间多一项「在访达中显示」（我们原来就有）。改名、移除经官方会话区自带的对话框。
 * 没有官方的「归档所有对话」。
 */
export function registerWorkspaceMenu(
  provider: SidebarWorkspacesItem,
  lookup: (workspaceId: string) => { readonly title: string } | undefined,
  t: Translate,
): () => void {
  const request = (workspaceId: string, displayTitle: string, action: 'rename' | 'delete') => {
    const workspace = lookup(workspaceId);
    if (workspace === undefined) return;
    useSidebarOverlays
      .getState()
      .requestWorkspaceAction({ action, workspaceId, displayTitle, storedTitle: workspace.title });
  };
  return contextMenus.register({
    id: 'workspace.actions',
    target: 'workspace',
    order: 100,
    resolve: ({ workspaceId, displayTitle }) =>
      [
        ...(provider.renameWorkspace
          ? [
              {
                id: 'rename',
                label: t('rename'),
                icon: { key: 'workspace.rename' },
                run: () => request(workspaceId, displayTitle, 'rename'),
              },
            ]
          : []),
        ...(provider.revealWorkspace
          ? [
              {
                id: 'reveal',
                label: provider.revealLabel ?? '打开文件夹',
                run: () => provider.revealWorkspace?.(workspaceId),
              },
            ]
          : []),
        ...(provider.removeWorkspace
          ? [
              {
                id: 'delete',
                label: t('delete.workspace'),
                icon: { key: 'workspace.delete' },
                danger: true,
                separatorBefore: true,
                run: () => request(workspaceId, displayTitle, 'delete'),
              },
            ]
          : []),
      ] as MenuAction[],
  });
}
