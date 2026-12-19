/**
 * 右侧工作区：直接用官方 dsh-client-ui-sidebar-right 的 RightbarSeat（标签条、分栏、浮窗、全屏、收起、开始页入口，
 * 停靠规则全在官方），我们给它右栏的宽度、把展开状态报回对话页的布局，按标签类型分派正文：
 * 开始页（官方 GuideBody）、文件页（官方文件页，FilesPage.tsx）、文件（预览或编辑）、插件界面、扩展登记的视图。
 * 正文要的对话数据（文件怎么读、插件界面长什么样）由对话页经 PaneContentProvider 给。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit/client';
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import { RightbarSeat } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/SidebarRight.tsx';
import { GuideBody } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tabs/guide/GuideBody.tsx';
import { GUIDE_ID } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tabs/guide/definition.ts';
import {
  tabInfoFactory,
  type TabHookContext,
} from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-info.ts';
import { useContextMenu, useContextMenuTarget } from '../../official/contextMenu';
import { valueHook } from '../../official/store';
import { FilesPage } from './FilesPage';
import {
  controller,
  FILES_ID,
  measure,
  openFilesPageIn,
  paneT,
  pathOfAddress,
  pluginOfAddress,
  reportAutoFullscreen,
  show,
  surfaceOf,
  tabs,
  viewOfAddress,
} from './pane';
import { migrateOldTabs } from './migrate';
import { PANE_SHORTCUTS, paneShortcutOf, runPaneShortcut } from './shortcuts';
import { sourcePathOf } from './workspaceFiles';
import './workspacePane.css';

/** 右栏正文要的对话数据：按地址给出正文（文件、插件界面、扩展视图）；文件页的数据经 workspaceFiles.ts 登记 */
export interface PaneContent {
  /** 文件标签的正文；useTabInfo 是官方给这个标签的（标签、所在的格、标签操作），文件标签的目录树与重新载入要用 */
  readonly fileBody: (path: string, useTabInfo: UseSidebarRightTabInfo) => ReactNode;
  readonly pluginBody: (plugin: string, ui: string) => ReactNode;
  readonly viewBody: (pane: string, id: string, title: string) => ReactNode;
  /** 插件界面标签上的字：按这段对话现在能用的插件界面现取（打开时名字可能还没取到） */
  readonly pluginTitle: (plugin: string, ui: string) => string | undefined;
}

const PaneContentContext = createContext<PaneContent | null>(null);
export const PaneContentProvider = PaneContentContext.Provider;

type SeatProps = Parameters<typeof RightbarSeat>[0];
type GuideProps = Parameters<typeof GuideBody>[0];

const WIDTH_KEY = 'kw.workspace-pane.width';
const MIN_WIDTH = 360;
const DEFAULT_WIDTH = 575;
/** 右栏最宽给对话栏留这么多（拖的时候、窗口变窄时都按它收） */
const CHAT_ROOM = 320;
const maxWidthIn = (viewport: number) => Math.max(MIN_WIDTH, viewport - CHAT_ROOM);

function readWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(stored) && stored >= MIN_WIDTH ? stored : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function saveWidth(width: number): void {
  try {
    window.localStorage.setItem(WIDTH_KEY, String(Math.round(width)));
  } catch {
    // 存不下就只在本页有效
  }
}

const tabTypes = {
  subscribe: (listener: () => void) => tabs.subscribe(listener),
  getSnapshot: () => tabs.entries(),
};
const guideEntries = {
  subscribe: (listener: () => void) => tabs.subscribe(listener),
  getSnapshot: () => tabs.guide(),
};
/** 官方可观察值（getSnapshot、subscribe）→ 官方组件要的 useXxx(selector) */
function snapshotHook<T>(source: { subscribe: (listener: () => void) => () => void; getSnapshot: () => T }) {
  return function useValue<R>(selector: (value: T) => R): R {
    return selector(useSyncExternalStore(source.subscribe, source.getSnapshot));
  };
}
const useTabTypes = snapshotHook(tabTypes);
const useGuideEntries = snapshotHook(guideEntries);
const noRetain = () => () => undefined;
const useShortcutsHook = valueHook(PANE_SHORTCUTS);

/** 官方席位填空时用默认渲染：开始页的入口卡片、「更多」菜单都有官方的默认样子 */
const fallbackSlot = (_name: string, _props: unknown, options?: { readonly fallback?: ReactNode }) =>
  options?.fallback ?? null;

function TabBody({
  conversationId,
  entryKey,
  hookContext,
}: {
  readonly conversationId: string;
  readonly entryKey: string;
  readonly hookContext: TabHookContext;
}) {
  const content = useContext(PaneContentContext);
  const useTabInfo = useMemo(
    () => tabInfoFactory({ sessionId: conversationId } as never, hookContext),
    [conversationId, hookContext],
  );
  if (entryKey === GUIDE_ID) {
    const props = {
      useTabInfo,
      useGuideEntries,
      renderSlot: fallbackSlot,
      renderSlotChain: fallbackSlot,
      useShortcuts: useShortcutsHook,
      useEntryPins: valueHook([]),
      useEntryActions: valueHook(false),
      setPinned: () => undefined,
      t: paneT,
    };
    return <GuideBody {...(props as unknown as GuideProps)} />;
  }
  if (entryKey === FILES_ID) return <FilesPage conversationId={conversationId} useTabInfo={useTabInfo} />;
  return <AddressedBody conversationId={conversationId} useTabInfo={useTabInfo} content={content} />;
}

function AddressedBody({
  conversationId,
  useTabInfo,
  content,
}: {
  readonly conversationId: string;
  readonly useTabInfo: () => { readonly tab: { readonly navigation: { readonly address?: string } } };
  readonly content: PaneContent | null;
}) {
  const { address } = useTabInfo().tab.navigation;
  if (content === null) return null;
  // 官方先建标签再设地址：刚建出来那一下还没有地址
  if (address === undefined) return null;
  const path = pathOfAddress(address);
  if (path !== undefined) return content.fileBody(sourcePathOf(conversationId, path), useTabInfo as never);
  const plugin = pluginOfAddress(address);
  if (plugin !== undefined) return content.pluginBody(plugin.plugin, plugin.ui);
  const view = viewOfAddress(address);
  if (view !== undefined) return content.viewBody(view.pane, view.id, view.title);
  return null;
}

/** 插件界面标签的标题：按地址找这段对话现在的插件界面名字，找不到用登记时的标题 */
function PluginTitle({
  conversationId,
  hookContext,
  fallback,
}: {
  readonly conversationId: string;
  readonly hookContext: TabHookContext;
  readonly fallback?: ReactNode;
}) {
  const content = useContext(PaneContentContext);
  const useTabInfo = useMemo(
    () => tabInfoFactory({ sessionId: conversationId } as never, hookContext),
    [conversationId, hookContext],
  );
  const { address } = (
    useTabInfo() as { readonly tab: { readonly navigation: { readonly address?: string } } }
  ).tab.navigation;
  const plugin = address === undefined ? undefined : pluginOfAddress(address);
  const title = plugin === undefined ? undefined : content?.pluginTitle(plugin.plugin, plugin.ui);
  return <>{title ?? fallback ?? null}</>;
}

/** 右栏展开时对话页要让出的宽度；收起、全屏（盖住整个窗口）时为 0 */
export interface PanePresentation {
  readonly track: number;
  readonly fullscreen: boolean;
}

/** 桌面端（Electron 里）照官方桌面端：文件页再加 ⌘P（网页上它是浏览器的打印） */
const DESKTOP = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);
const isPrimaryP = (event: KeyboardEvent) =>
  (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.code === 'KeyP';

export function WorkspacePane({
  conversationId,
  hasFiles,
  onPresentation,
}: {
  readonly conversationId: string;
  /** 这段对话列得出工作目录（有文件页） */
  readonly hasFiles: boolean;
  readonly onPresentation: (presentation: PanePresentation) => void;
}) {
  const surface = surfaceOf(conversationId);
  const sessionId = conversationId as unknown as SessionId;
  const [width, setWidth] = useState(readWidth);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  // 窄于 768px 官方自动全屏；推挤形态要放得下（同官方外壳给的 canShow）
  const canShow = viewport >= 768;
  // 存下来的宽度是在别的窗口大小下拖的：大屏上拖宽了、换到小窗口时按现在的窗口收，不把对话栏挤没
  const paneWidth = Math.min(width, maxWidthIn(viewport));
  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  useEffect(() => {
    show(sessionId);
    // 旧版右栏存在浏览器里的标签第一次打开时搬过来
    migrateOldTabs(conversationId);
    return () => show(undefined);
  }, [sessionId, conversationId]);
  // 快捷键（照官方网页端默认）：右侧栏、分栏、全屏、关闭标签、文件页
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const shortcut = paneShortcutOf(event) ?? (DESKTOP && isPrimaryP(event) ? 'files' : undefined);
      if (shortcut === undefined) return;
      if (shortcut === 'files') {
        if (!hasFiles) return;
        event.preventDefault();
        openFilesPageIn(conversationId);
        return;
      }
      if (runPaneShortcut(shortcut)) event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [conversationId, hasFiles]);
  // 官方报回来的展开状态：展开且推挤（不是全屏）时这一栏占宽度，对话页让出来
  const [state, setState] = useState({ shown: false, track: false, fullscreen: false });
  const shown = state.shown && state.track;
  useEffect(() => {
    onPresentation({ track: shown ? paneWidth : 0, fullscreen: state.shown && state.fullscreen });
  }, [onPresentation, shown, state, paneWidth]);
  const renderSlot = useCallback(
    (
      name: string,
      _props: unknown,
      options: {
        readonly entryKey?: string;
        readonly fallback?: ReactNode;
        readonly hookContext?: TabHookContext;
      },
    ) => {
      if (options.hookContext === undefined) return options.fallback ?? null;
      if (name === 'sidebar.right.pane.tab')
        return (
          <TabBody
            conversationId={conversationId}
            entryKey={options.entryKey ?? ''}
            hookContext={options.hookContext}
          />
        );
      if (name === 'sidebar.right.pane.tab.title' && options.entryKey === 'kw/plugin')
        return (
          <PluginTitle
            conversationId={conversationId}
            hookContext={options.hookContext}
            fallback={options.fallback}
          />
        );
      return options.fallback ?? null;
    },
    [conversationId],
  );
  // 传给官方组件的回调按对话固定下来：官方在 effect 依赖里用它们（例如卸载时报「收起」），每次渲染换一个就会来回触发
  const stable = useMemo(
    () => ({
      syncPresentation: (next: { shown: boolean; track: boolean; fullscreen: boolean }) =>
        setState((current) =>
          current.shown === next.shown &&
          current.track === next.track &&
          current.fullscreen === next.fullscreen
            ? current
            : next,
        ),
      measureRoom: (canSplitPane: (paneId: string) => boolean) => measure(sessionId, canSplitPane as never),
      openTab: (kind: string, options?: object) => controller.openTabIn(sessionId, kind, options),
      closeTab: (tabId: TabId) => controller.closeIn(sessionId, tabId),
      splitPane: (paneId: string) => controller.split(paneId as never),
      toggleFullscreen: () => {
        const target = controller.commandTarget();
        if (target !== undefined) controller.toggleFullscreen(target);
      },
      // 官方的按键订阅钩子（keyedHooks.tabNavigation）：每个标签的导航（地址、参数）是一份可观察值
      useTabNavigation: function useTabNavigation<R>(key: string, selector?: (value: unknown) => R) {
        const source = controller.tabDomain.occurrence(sessionId, { id: key as TabId }).navigation;
        const value = useSyncExternalStore(source.subscribe, source.getSnapshot);
        return selector ? selector(value) : value;
      },
      occurrence: (tab: { readonly id: TabId }) => controller.tabDomain.occurrence(sessionId, tab),
      useFlash: snapshotHook(controller.flashOf(sessionId)),
    }),
    [sessionId],
  );
  const props = {
    sessionId,
    width: paneWidth,
    viewportWidth: viewport,
    canShow,
    active: true,
    retainTab: noRetain,
    useStore: surface.useStore,
    actions: surface.actions,
    t: paneT,
    renderSlot,
    reportAutoFullscreen,
    useContextMenu,
    useContextMenuTarget,
    useTabTypes,
    useShortcuts: useShortcutsHook,
    ...stable,
  };
  return (
    <div
      className={shown ? 'kw-workspace-pane is-shown' : 'kw-workspace-pane'}
      style={{ ['--kw-workspace-pane-width' as string]: `${paneWidth}px` }}
    >
      <PaneResizer width={paneWidth} onResize={setWidth} onDone={saveWidth} />
      <RightbarSeat {...(props as unknown as SeatProps)} />
    </div>
  );
}

/** 右栏左边缘拖动改宽度（官方由外壳框架给，我们的外壳没有）：宽度记在本浏览器里 */
function PaneResizer({
  width,
  onResize,
  onDone,
}: {
  readonly width: number;
  readonly onResize: (width: number) => void;
  readonly onDone: (width: number) => void;
}) {
  const start = useRef<{ x: number; width: number } | null>(null);
  const latest = useRef(width);
  useEffect(() => {
    latest.current = width;
  }, [width]);
  const finish = () => {
    if (start.current !== null) onDone(latest.current);
    start.current = null;
  };
  return (
    <div
      className="kw-workspace-pane-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整右侧工作区宽度"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width: latest.current };
      }}
      onPointerMove={(event) => {
        if (start.current === null) return;
        const max = maxWidthIn(window.innerWidth);
        onResize(Math.min(max, Math.max(MIN_WIDTH, start.current.width + start.current.x - event.clientX)));
      }}
      onPointerUp={finish}
      // 松手没到这里（系统手势、窗口失焦把指针收走）时也收尾，否则之后鼠标只是划过也会接着改宽度
      onLostPointerCapture={finish}
    />
  );
}
