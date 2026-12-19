/**
 * 左栏会话的动作（官方会话区 index.ts 里注入给行按钮、菜单、对话框的那些）：打开、新建、置顶、归档（含停止并归档、撤销）、
 * 改名、标已读未读、复制编号、删除（我们多的一项，带确认）。数据都走业务服务，成功后刷新列表。
 * 规则同官方：静止的直接归档并给带「撤销」的提示；宿主说还有工作在跑就弹「停止并归档」；归档当前打开的那段就回到新对话页。
 */
import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import {
  activityOfRefusal,
  archiveConversation,
  deleteConversation,
  markConversationRead,
  markConversationUnread,
  pinConversation,
  renameConversation,
  unarchiveConversation,
} from '../../api/conversations';
import { readableError } from '../../api/http';
import { confirm } from '../../ui/confirmStore';
import { toast } from '../../ui/toastStore';
import { CONVERSATIONS_KEY } from '../conversations/queries';
import { forgetSurface } from '../workspace-pane/pane';
import { useSidebarOverlays } from './overlays';
import { workspaceView } from './viewStore';

export interface SessionActions {
  readonly open: (sessionId: string) => void;
  readonly startSession: () => void;
  readonly pinSession: (sessionId: string) => void;
  readonly unpinSession: (sessionId: string) => void;
  readonly archiveSession: (sessionId: string, displayTitle?: string) => void;
  readonly stopAndArchiveSession: (sessionId: string) => Promise<void>;
  readonly unarchiveSession: (sessionId: string) => Promise<void>;
  readonly renameSession: (sessionId: string, title: string) => Promise<void>;
  readonly requestSessionRename: (sessionId: string, currentTitle: string) => void;
  readonly markSession: (sessionId: string, unread: boolean) => void;
  readonly copySessionId: (sessionId: string) => Promise<void>;
  readonly deleteSession: (sessionId: string, displayTitle: string) => Promise<void>;
  readonly showArchived: () => void;
  readonly notifyArchivedNotOpenable: () => void;
}

const pathOf = (sessionId: string) => `/chat/${encodeURIComponent(sessionId)}`;

export function useSessionActions(currentId: string | undefined): SessionActions {
  const navigate = useNavigate();
  const client = useQueryClient();
  return useMemo(() => {
    const overlays = useSidebarOverlays.getState;
    const refresh = () => client.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    const leaveIfCurrent = (sessionId: string) => {
      if (sessionId === currentId) navigate('/chat', { replace: true });
    };
    const pin = (sessionId: string, pinned: boolean) => {
      pinConversation(sessionId, pinned).then(refresh, () =>
        overlays().showToast({ kind: pinned ? 'pinFailed' : 'unpinFailed' }),
      );
    };
    const archive = async (sessionId: string, stop: boolean) => {
      await archiveConversation(sessionId, { stop });
      overlays().showToast({ kind: stop ? 'stoppedAndArchived' : 'archived', sessionId });
      leaveIfCurrent(sessionId);
      await refresh();
    };
    return {
      open: (sessionId) => navigate(pathOf(sessionId)),
      startSession: () => navigate('/chat'),
      pinSession: (sessionId) => pin(sessionId, true),
      unpinSession: (sessionId) => pin(sessionId, false),
      archiveSession: (sessionId, displayTitle = '') => {
        archive(sessionId, false).catch((error: unknown) => {
          const activity = activityOfRefusal(error);
          if (activity === undefined) {
            toast.error(readableError(error, '没能归档，请稍后重试'));
            return;
          }
          overlays().requestArchiveConfirm({ sessionId, displayTitle, activity });
        });
      },
      // 失败时抛给官方的确认框，由它在框里显示原因（同官方）
      stopAndArchiveSession: (sessionId) =>
        archive(sessionId, true).catch((error: unknown) => {
          throw new Error(readableError(error, '没能归档，请稍后重试'));
        }),
      unarchiveSession: async (sessionId) => {
        try {
          await unarchiveConversation(sessionId);
          await refresh();
        } catch (error) {
          toast.error(readableError(error, '没能取消归档，请稍后重试'));
        }
      },
      renameSession: async (sessionId, title) => {
        await renameConversation(sessionId, title);
        await refresh();
      },
      requestSessionRename: (sessionId, currentTitle) =>
        overlays().requestRename({ sessionId, currentTitle }),
      markSession: (sessionId, unread) => {
        (unread ? markConversationUnread(sessionId) : markConversationRead(sessionId)).then(
          refresh,
          (error: unknown) => toast.error(readableError(error)),
        );
      },
      copySessionId: async (sessionId) => {
        try {
          await navigator.clipboard.writeText(sessionId);
          overlays().showToast({ kind: 'sessionIdCopied' });
        } catch {
          overlays().showToast({ kind: 'sessionIdCopyFailed' });
        }
      },
      deleteSession: async (sessionId, displayTitle) => {
        const ok = await confirm({
          title: `删除对话「${displayTitle || '未命名'}」？`,
          description: '删除后对话内容与执行记录都无法恢复。',
          okText: '删除',
          danger: true,
        });
        if (!ok) return;
        try {
          await deleteConversation(sessionId);
          leaveIfCurrent(sessionId);
          // 右侧工作区按对话存在这台浏览器里的停靠面（开着哪些标签）一并清掉，不然删掉的对话的记录一直留着；
          // 先离开再清，免得还开着的那页又按这段对话建一份
          forgetSurface(sessionId);
          await refresh();
        } catch (error) {
          toast.error(readableError(error, '没能删除，请稍后重试'));
        }
      },
      showArchived: () => workspaceView.actions.setArchivedFilter('show'),
      notifyArchivedNotOpenable: () => overlays().showToast({ kind: 'archivedNotOpenable' }),
    };
  }, [client, currentId, navigate]);
}
