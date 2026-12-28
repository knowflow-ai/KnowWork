/**
 * 左栏的会话区：整块直接用官方 dsh-client-ui-workspace 的 WorkspaceBrowser（区头、搜索、视图选项、分组或平铺列表、
 * 水位线、拖拽排序、行与状态、悬浮卡片），和官方的改名、编辑工作区对话框、「停止并归档」确认框、提示条、右键菜单；
 * 我们只把业务服务的数据整理成它要的样子、把动作接到业务服务。
 * 桌面端的本机文件夹由扩展经插槽 app.sidebar.workspaces 给（官方的工作区分组）；网页端没有文件夹，云端对话都在官方的
 * 「未分组」那一组（我们叫「云端对话」），照官方水位线先露 5 条、「展开其余 N 个会话」。分组还是平铺按官方的视图设置。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type UIEvent } from 'react';
import { useMatch, useNavigate } from 'react-router';
// 只引类型：官方左栏外壳往插槽类型里扩出会话区拿到的外壳属性（wide、usePanelInfo、useSectionScroller……）
import type { UseSectionScroller } from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client';
import type { WorkspaceBrowserProps } from '@deepseek-ai/dsh-client-ui-workspace/src/client/contract/slots.ts';
import { WorkspaceBrowser } from '@deepseek-ai/dsh-client-ui-workspace/src/client/rows/WorkspaceBrowser.tsx';
import { SessionRenameDialog } from '@deepseek-ai/dsh-client-ui-workspace/src/client/session-actions/RenameSession.tsx';
import { SessionArchiveConfirmDialog } from '@deepseek-ai/dsh-client-ui-workspace/src/client/session-actions/ArchiveSession.tsx';
import { WorkspaceToast } from '@deepseek-ai/dsh-client-ui-workspace/src/client/toast/Toast.tsx';
import { searchConversations, type ConversationSummary } from '../../api/conversations';
import { ContextMenuOverlay, useContextMenu, useContextMenuOpener } from '../../official/contextMenu';
import { valueHook } from '../../official/store';
import { slotItems, type SidebarWorkspace } from '../../slots/registry';
import { useSidebar } from '../../stores/sidebar';
import { useSidebarOverlays } from './overlays';
import { useMySchedules } from '../schedules/queries';
import { makeRenderSlot, renderFactorySlot } from './rowSlots';
import { activeSchedulesByConversation } from './scheduleFacts';
import { registerSessionMenu, registerWorkspaceMenu, renderMenuIcon, SIDEBAR_SHORTCUTS } from './sessionMenu';
import { mergeConversations, organization, toSessionList, toStatusSnapshot } from './sessionModel';
import { searchFrames } from './sessionSearch';
import { WorkspaceEditor } from './WorkspaceEditor';
import { sessionShortcutOf } from './shortcuts';
import { useSessionActions } from './useSessionActions';
import { useSidebarSessions } from './useSidebarSessions';
import { workspaceView } from './viewStore';
import { sidebarT, toastDisplay } from './wording';
import './sidebar.css';

type Props = WorkspaceBrowserProps;
// 官方组件的属性类型里有一部分全局钩子由官方别的界面包（layout、session）往类型里扩，我们没装那些包：接线对象按能对上的
// 官方类型写好，传给组件时整体转换一次
type BrowserProps = Parameters<typeof WorkspaceBrowser>[0];
type RenameProps = Parameters<typeof SessionRenameDialog>[0];
type ArchiveConfirmProps = Parameters<typeof SessionArchiveConfirmDialog>[0];
type ToastProps = Parameters<typeof WorkspaceToast>[0];
const NO_WORKSPACES: readonly WorkspaceView[] = [];
const noWorkspaces = () => NO_WORKSPACES;
const SEARCH_LIMIT = 20;
// 搜索一次就搜全（没有边建索引边搜），不用隔一会儿再搜
const noSearchRetry = valueHook(undefined);
const allowed = () => true;
// 区头没有别的包登记的按钮
const noHeaderActions = valueHook(0);
// 组的排序桌面端还存不了（主进程的工作区接口没有排序），组不给拖
const workspaceAllowed = (_workspaceId: string, action: string) =>
  action !== 'workspace/insertWorkspaceBefore';
const noScroller = { bindScrollerRef: () => undefined };

function useCurrentId(): string | undefined {
  const match = useMatch('/chat/:conversationId');
  return match?.params.conversationId;
}

/** 官方「未分组」那一组的键（dsh-client-ui-workspace 的 UNGROUPED_KEY）：我们叫它「云端对话」 */
const UNGROUPED = '';

type Order = ReturnType<typeof organization>;
const sameIds = (one: readonly unknown[], other: readonly unknown[]) =>
  one.length === other.length && one.every((id, index) => id === other[index]);

/** 置顶、归档的那两份编号，内容没变就保持原来的引用 */
function useStableOrder(next: Order): Order {
  const [kept, setKept] = useState(next);
  const same =
    sameIds(kept.pinnedSessionIds, next.pinnedSessionIds) &&
    sameIds(kept.archivedSessionIds, next.archivedSessionIds);
  if (same) return kept;
  setKept(next);
  return next;
}

/**
 * @param wide 展开（收起时是窄栏图标）
 * @param useSectionScroller 外壳的滚动接力（官方 SidebarRoot 交给会话区的那个）：入口和会话区共用一个滚动区，往下先把入口
 *   滚走、再滚会话列表；不给就是会话区自己滚
 */
export function RecentSessions({
  wide,
  useSectionScroller = () => noScroller,
}: {
  readonly wide: boolean;
  readonly useSectionScroller?: UseSectionScroller;
}) {
  const currentId = useCurrentId();
  const actions = useSessionActions(currentId);
  const provider = slotItems('app.sidebar.workspaces')[0];
  const navigate = useNavigate();
  const workspaces = (provider?.useWorkspaces ?? noWorkspaces)() as readonly WorkspaceView[];
  const archivedFilter = workspaceView.useStore((state) => state.archivedFilter ?? 'default');
  const data = useSidebarSessions(archivedFilter !== 'default');
  // 搜索命中的对话并进列表数据：官方的搜索结果按列表里的数据显示，已归档的命中在默认列表里没有
  const [searchHits, setSearchHits] = useState<readonly ConversationSummary[]>([]);
  const items = useMemo(() => mergeConversations(data.items, searchHits), [data.items, searchHits]);
  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  // 菜单、快捷键在事件发生时才查这段对话此刻的样子（不跟着列表刷新重新登记菜单）；渲染时直接用 byId
  const lookupRef = useRef(byId);
  useEffect(() => {
    lookupRef.current = byId;
  }, [byId]);
  const lookup = useCallback((id: string) => lookupRef.current.get(id), []);
  // 本机文件夹里的对话：悬浮卡片上写工作目录
  const cwdOf = useMemo(() => {
    const paths = new Map(
      workspaces.flatMap((workspace) => workspace.sessionIds.map((id) => [id as string, workspace.path])),
    );
    return (id: string) => paths.get(id);
  }, [workspaces]);
  const list = useMemo(
    () => toSessionList(items, currentId, data.loading, cwdOf),
    [items, currentId, data.loading, cwdOf],
  );
  const statuses = useMemo(() => toStatusSnapshot(items), [items]);
  // 官方搜索在已归档的那份列表变了时重新搜一遍（按引用比）：搜到的对话并进来以后内容没变就还是同一份，否则搜完又搜、停不下来
  const order = useStableOrder(useMemo(() => organization(items), [items]));
  const grouped = useMemo(
    () => new Set(workspaces.flatMap((workspace) => workspace.sessionIds)),
    [workspaces],
  );
  const overlays = useSidebarOverlays();

  useEffect(() => registerSessionMenu(actions, lookup, sidebarT), [actions, lookup]);
  const workspacesRef = useRef(workspaces);
  useEffect(() => {
    workspacesRef.current = workspaces;
  }, [workspaces]);
  useEffect(() => {
    if (provider === undefined) return undefined;
    const find = (id: string) => workspacesRef.current.find((workspace) => workspace.workspaceId === id);
    return registerWorkspaceMenu(provider, find, sidebarT);
  }, [provider]);

  // 快捷键（shortcuts.ts）：搜索展开区头搜索框（侧栏收起时官方会话区先请求展开），其余作用在当前打开的对话上
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const shortcut = sessionShortcutOf(event);
      if (shortcut === undefined) return;
      if (shortcut === 'search') {
        event.preventDefault();
        useSidebarOverlays.getState().requestSearch();
        return;
      }
      const current = currentId === undefined ? undefined : lookup(currentId);
      if (current === undefined) return;
      event.preventDefault();
      if (shortcut === 'rename') actions.requestSessionRename(current.id, current.title);
      else if (shortcut === 'archive' && current.archivedAt === null)
        actions.archiveSession(current.id, current.title);
      else if (shortcut === 'toggleRead' && current.archivedAt === null)
        actions.markSession(current.id, !current.unread);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions, currentId, lookup]);

  const searchSessions = useCallback<Props['searchSessions']>(
    ({ query }, signal) =>
      searchFrames(
        async () => {
          const hits = await searchConversations(query);
          if (!signal.aborted) setSearchHits(hits);
          return hits;
        },
        query,
        signal,
      ),
    [],
  );

  const useStore = workspaceView.useStore as unknown as Props['useStore'];
  const flat = workspaceView.useStore((state) => state.groupBy === 'flat');
  // 官方的组默认收起（只有当前对话所在的组自己展开）；网页端只有「云端对话」一组，收起就只剩一行组名：
  // 没设过时默认展开（官方 store 的 setGroupExpanded；用户收起后照官方记住）
  const ungroupedSet = workspaceView.useStore((state) => state.groupExpansion[UNGROUPED] !== undefined);
  useEffect(() => {
    if (workspaces.length === 0 && !ungroupedSet) workspaceView.actions.setGroupExpanded(UNGROUPED, true);
  }, [workspaces.length, ungroupedSet]);
  // 行首的定时任务时钟：「我的定时任务」那一份列表（侧栏入口也用它），按对话挑出在跑的
  const scheduleList = useMySchedules().data;
  const schedules = useMemo(() => activeSchedulesByConversation(scheduleList ?? []), [scheduleList]);
  const renderSlot = useMemo(
    () =>
      makeRenderSlot({
        actions,
        lookup: (id: string) => byId.get(id),
        pinned: new Set(order.pinnedSessionIds),
        archived: new Set(order.archivedSessionIds),
        grouped,
        schedules,
      }),
    [actions, byId, order, grouped, schedules],
  );
  const workspaceState = useMemo(
    () => ({
      items: workspaces,
      archivedSessionIds: order.archivedSessionIds,
      pinnedSessionIds: order.pinnedSessionIds,
      state: 'idle' as const,
      phase: 'ready',
      error: null,
    }),
    [workspaces, order],
  );
  const shortcutState = useMemo(
    () => ({
      searchRequest: overlays.searchRequest,
      addRequested: false,
      directoryBusy: false,
      renameTarget: null,
    }),
    [overlays.searchRequest],
  );
  const expandSidebar = useCallback(() => {
    const sidebar = useSidebar.getState();
    if (sidebar.collapsed || sidebar.folded) sidebar.toggle();
  }, []);
  const archivedVisible = archivedFilter !== 'default';

  const wiring = {
    wide,
    usePanelInfo: valueHook({ activePanelId: null }),
    expandSidebar,
    useSectionScroller,
    useSessions: valueHook(list),
    useSessionStatus: valueHook(statuses),
    useSessionAccess: allowed,
    useWorkspaceAccess: workspaceAllowed,
    useWorkspaces: valueHook(workspaceState),
    useStore,
    actions: workspaceView.actions,
    startSession: (workspaceId?: string) =>
      workspaceId !== undefined && provider?.newSessionPath
        ? navigate(provider.newSessionPath(workspaceId))
        : actions.startSession(),
    open: actions.open,
    requestSessionRename: actions.requestSessionRename,
    notifyArchivedNotOpenable: actions.notifyArchivedNotOpenable,
    useHeaderActionCount: noHeaderActions,
    deleteWorkspace: provider?.removeWorkspace ?? (async () => undefined),
    insertWorkspaceBefore: async () => undefined,
    // 官方选文件夹流程不用（addRequested 一直是 false）：区头「添加文件夹」直接交给扩展弹系统的选文件夹
    createWorkspace: () => Promise.reject(new Error('请用区头的添加文件夹')),
    useWorkspaceActionRequest: valueHook(overlays.workspaceAction),
    settleWorkspaceAction: overlays.settleWorkspaceAction,
    unarchiveSession: actions.unarchiveSession,
    searchSessions,
    searchResultLimit: SEARCH_LIMIT,
    useSearchRetryMs: noSearchRetry,
    useSearchRetryMaxMs: noSearchRetry,
    useDirectoryFlow: valueHook(provider?.addWorkspace !== undefined),
    useHostInfo: valueHook({ home: provider?.home }),
    useShortcuts: valueHook(SIDEBAR_SHORTCUTS),
    useWorkspaceShortcuts: valueHook(shortcutState),
    requestSearch: overlays.requestSearch,
    requestAddWorkspace: () => void provider?.addWorkspace?.(),
    closeAddWorkspace: () => undefined,
    setDirectoryBusy: () => undefined,
    renderSlot,
    renderFactorySlot,
    useContextMenu: useContextMenu,
    useContextMenuOpener: useContextMenuOpener,
    t: sidebarT,
  };

  // 分页（useSidebarSessions）：列表滚到离底部不到一屏时取下一页；取回来还填不满左栏（没有滚动条）就再取，直到填满或取完
  const pager = useRef<HTMLDivElement>(null);
  const { hasMore, loadMore } = data;
  const onListScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      if (hasMore && target.scrollHeight - target.scrollTop - target.clientHeight < target.clientHeight)
        loadMore();
    },
    [hasMore, loadMore],
  );
  // 平铺时整份列表都画出来：填不满左栏就接着取。分组时官方按水位线先露 5 条，填不满是常态，不能一直取下去
  useEffect(() => {
    const root = pager.current?.firstElementChild;
    const room = pager.current?.parentElement;
    if (!flat || !hasMore || !root || !room) return;
    if (root.getBoundingClientRect().height < room.clientHeight - 1) loadMore();
  }, [items, flat, hasMore, loadMore]);
  // 分组时点「展开其余 N 个会话」（官方水位线每次多露 5 条）：顺手取下一页，展开到底前后面的已经到了
  const onExpandClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      // 收起那一下（aria-expanded 为 true）不用取
      const button = (event.target as Element).closest('[data-row-key^="overflow:"]');
      if (hasMore && button !== null && button.getAttribute('aria-expanded') === 'false') loadMore();
    },
    [hasMore, loadMore],
  );
  return (
    <>
      {/* 滚到底取下一页：官方列表区自己滚动，滚动事件不冒泡，在这层用捕获接住 */}
      <div
        ref={pager}
        className="kw-sidebar-pager"
        onScrollCapture={onListScroll}
        onClickCapture={onExpandClick}
      >
        <WorkspaceBrowser {...(wiring as unknown as BrowserProps)} />
      </div>
      <SessionRenameDialog
        {...({
          useRenameRequest: valueHook(overlays.renameRequest),
          settleSessionRename: overlays.settleRename,
          renameSession: actions.renameSession,
          t: sidebarT,
        } as unknown as RenameProps)}
      />
      <WorkspaceEditor
        workspaces={workspaces as unknown as readonly SidebarWorkspace[]}
        editing={overlays.editingWorkspace}
        provider={provider}
        onClose={overlays.settleWorkspaceEdit}
      />
      <SessionArchiveConfirmDialog
        {...({
          useArchiveRequest: valueHook(overlays.archiveRequest),
          settleSessionArchive: overlays.settleArchive,
          stopAndArchiveSession: actions.stopAndArchiveSession,
          t: sidebarT,
        } as unknown as ArchiveConfirmProps)}
      />
      {overlays.toast ? (
        <WorkspaceToast
          {...({
            ...toastDisplay(
              overlays.toast,
              sidebarT,
              overlays.dismissToast,
              { undoArchive: (id) => void actions.unarchiveSession(id), showArchived: actions.showArchived },
              archivedVisible,
            ),
            seq: overlays.toast.seq,
            onDone: overlays.dismissToast,
          } as unknown as ToastProps)}
        />
      ) : null}
      <ContextMenuOverlay shortcuts={SIDEBAR_SHORTCUTS} renderIcon={renderMenuIcon} />
    </>
  );
}
