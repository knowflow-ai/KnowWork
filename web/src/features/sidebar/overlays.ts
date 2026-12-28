/**
 * 左栏的几样浮层状态（同官方会话区 index.ts 里的几份可观察值）：改名对话框、「停止并归档」确认框、行操作提示条。
 * 官方组件经 useXxx(selector) 读它们（PropsHooks），动作在 useSessionActions 里。
 */
import { create } from 'zustand';
import type { ConversationActivity } from '../../api/conversations';

export interface RenameRequest {
  readonly sessionId: string;
  readonly currentTitle: string;
}

/** 工作区（本机文件夹）的移除请求：官方会话区里的确认框按它弹出 */
export interface WorkspaceActionRequest {
  readonly action: 'delete';
  readonly workspaceId: string;
  readonly displayTitle: string;
}

export interface ArchiveRequest {
  readonly sessionId: string;
  readonly displayTitle: string;
  readonly activity: readonly ConversationActivity[];
}

/** 官方 RowToast 的几种（只列我们用到的） */
export type RowToast =
  | { readonly kind: 'archived'; readonly sessionId: string }
  | { readonly kind: 'stoppedAndArchived'; readonly sessionId: string }
  | { readonly kind: 'sessionIdCopied' }
  | { readonly kind: 'sessionIdCopyFailed' }
  | { readonly kind: 'pinFailed' }
  | { readonly kind: 'unpinFailed' }
  | { readonly kind: 'archivedNotOpenable' };

export type RowToastState = RowToast & { readonly seq: number };

interface OverlayState {
  readonly renameRequest: RenameRequest | null;
  readonly archiveRequest: ArchiveRequest | null;
  readonly toast: RowToastState | null;
  readonly searchRequest: number;
  readonly workspaceAction: WorkspaceActionRequest | null;
  readonly requestWorkspaceAction: (request: WorkspaceActionRequest) => void;
  readonly settleWorkspaceAction: () => void;
  /** 正在编辑（改名）的工作区：官方「编辑工作区」对话框按它弹出 */
  readonly editingWorkspace: string | null;
  readonly requestWorkspaceEdit: (workspaceId: string) => void;
  readonly settleWorkspaceEdit: () => void;
  readonly requestRename: (request: RenameRequest) => void;
  readonly settleRename: () => void;
  readonly requestArchiveConfirm: (request: ArchiveRequest) => void;
  readonly settleArchive: () => void;
  readonly showToast: (toast: RowToast) => void;
  readonly dismissToast: () => void;
  /** 搜索快捷键（网页 ⌥⌘K、桌面端 ⌘K）：展开左栏的搜索框（官方工作区快捷键状态里的 searchRequest，每次加一） */
  readonly requestSearch: () => void;
}

export const useSidebarOverlays = create<OverlayState>((set) => ({
  renameRequest: null,
  archiveRequest: null,
  toast: null,
  searchRequest: 0,
  workspaceAction: null,
  requestWorkspaceAction: (request) => set({ workspaceAction: request }),
  settleWorkspaceAction: () => set({ workspaceAction: null }),
  editingWorkspace: null,
  requestWorkspaceEdit: (workspaceId) => set({ editingWorkspace: workspaceId }),
  settleWorkspaceEdit: () => set({ editingWorkspace: null }),
  requestRename: (request) => set({ renameRequest: request }),
  settleRename: () => set({ renameRequest: null }),
  requestArchiveConfirm: (request) => set({ archiveRequest: request }),
  settleArchive: () => set({ archiveRequest: null }),
  showToast: (toast) => set((state) => ({ toast: { ...toast, seq: (state.toast?.seq ?? 0) + 1 } })),
  dismissToast: () => set({ toast: null }),
  requestSearch: () => set((state) => ({ searchRequest: state.searchRequest + 1 })),
}));
