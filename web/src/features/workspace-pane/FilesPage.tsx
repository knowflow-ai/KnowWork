/**
 * 右侧工作区的文件页：直接用官方 dsh-client-ui-sidebar-files（0.2.3-alpha.4）的页面（FilesBody）、导航器（FileNavigator）、
 * 目录树（FileTree）、store 与业务面（filesFace：逐层列出、跟着变化、展开记忆、全工作区搜索与搜索设置，规则全在官方）。
 * 这里只是接线，照官方入口（src/client/index.ts 的 apply）去掉 cordis 与插槽运行时：
 * - 每段对话一份 store 和业务面（官方按会话分实例），数据经 workspaceFiles.ts 换成这段对话的文件来源；
 * - 树根是来源给的工作文件夹（官方从会话列表取工作目录，我们给它一份只有这一项的会话列表）；
 * - 官方插槽运行时给组件拼的属性（store、业务面与它的钩子、文案、画导航器和目录树）在这里按同样的名字拼好。
 * 文件预览旁的导航器（官方文件预览头部末端的开关、正文右边的目录树）也在这里接，和文件页同一份
 * store：开没开按格记，同一格的文件标签共用（官方规则）。见 NavigatorToggleFor、NavigatorBeside。
 * 云端对话的会话容器被空闲回收了时（列目录回 live=false），列的是这段对话交付过的文件：目录树上方说一句，免得以为文件丢了。
 */
import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit/client';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import { FilesBody } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/FilesBody.tsx';
import { FileNavigator } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/FileNavigator.tsx';
import { NavigatorToggle } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/NavigatorToggle.tsx';
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import { FileTree } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/FileTree.tsx';
import { createFilesStore } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/store.ts';
import { canOpenOf, filesFace } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/face.ts';
import {
  createSearchPreferenceBook,
  SEARCH_PREFERENCES_KEY,
} from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/search-preferences.ts';
import { useContextMenu } from '../../official/contextMenu';
import { bindStore } from '../../official/store';
import { Empty } from '../../ui/Empty';
import { registerFileMenus } from './fileMenus';
import { controller, filesT, tabs } from './pane';
import {
  listDirectory,
  searchFiles,
  useBrowsableFiles,
  useWorkspaceLive,
  watchDirectory,
} from './workspaceFiles';

// 树行与标题行的右键菜单（文件、文件夹）
registerFileMenus();

interface Observable<T> {
  readonly getSnapshot: () => T;
  readonly subscribe: (listener: () => void) => () => void;
}

/** 官方标签的导航（地址、参数）：在布局操作里记下，等它画完再通知（照官方入口） */
function navigationOf(sessionId: SessionId, tabId: TabId) {
  const source = controller.tabDomain.occurrence(sessionId, { id: tabId }).navigation;
  return {
    getSnapshot: () => source.getSnapshot(),
    subscribe: (listener: () => void) => {
      let active = true;
      const unsubscribe = source.subscribe(() => {
        queueMicrotask(() => {
          if (active) listener();
        });
      });
      return () => {
        active = false;
        unsubscribe();
      };
    },
  };
}

// 搜索设置按工作文件夹记在浏览器里（官方的键），所有对话共用一本
const preferences = createSearchPreferenceBook(
  createSnapshotStore<unknown>({}, { persist: { name: SEARCH_PREFERENCES_KEY } }),
);
const faceOf = filesFace(
  listDirectory,
  watchDirectory,
  canOpenOf(tabs as never),
  navigationOf as never,
  searchFiles,
  preferences,
);
const handle = createFilesStore();

/** 官方可观察值 → useXxx(selector)；按键取的 → useXxx(key) */
function observedHook<T>(source: Observable<T>) {
  return function useObserved<R>(selector: (value: T) => R): R {
    return selector(useSyncExternalStore(source.subscribe, source.getSnapshot));
  };
}
function keyedHook<T>(of: (key: string) => Observable<T>) {
  return function useKeyed(key: string): T {
    const source = useMemo(() => of(key), [key]);
    return useSyncExternalStore(source.subscribe, source.getSnapshot);
  };
}

/** 每段对话一份：官方 store 实例、业务面，和插槽运行时由它们拼出的属性 */
function createPage(conversationId: string) {
  const sessionId = conversationId as unknown as SessionId;
  const instance = handle.create(conversationId);
  // 第三个参数是官方给快捷键找「文件预览旁的导航器」用的登记；我们没有那种导航器
  const face = faceOf(sessionId, instance, () => () => undefined);
  const store = bindStore({ create: () => instance });
  const { hooks, keyedHooks, ...actions } = face;
  return {
    sessionId,
    useStore: store.useStore,
    actions: store.actions,
    ...actions,
    useCanOpen: observedHook(hooks.canOpen),
    useRowWidth: keyedHook(keyedHooks.rowWidth),
    useSearchPreferences: keyedHook(keyedHooks.searchPreferences),
    t: filesT,
    useContextMenu,
  };
}

const pages = new Map<string, ReturnType<typeof createPage>>();
function pageOf(conversationId: string) {
  const known = pages.get(conversationId);
  if (known !== undefined) return known;
  const created = createPage(conversationId);
  pages.set(conversationId, created);
  return created;
}

// 目录树的行旁附加内容：官方默认没有（选的是一个空组件）；目录树按引用比较属性，放模块级保持不变
const noSlot = () => null;
const useFactorySlot = (_name: string, fallback: unknown) => fallback;
const noFolder = { get: () => undefined, subscribe: () => () => undefined };

const RECYCLED_NOTE =
  '工作目录一段时间没用已经回收，这里列的是对话里交付过的文件；接着对话时会重新建工作目录。';

type FilesBodyProps = Parameters<typeof FilesBody>[0];
type NavigatorProps = Parameters<typeof FileNavigator>[0];
type ToggleProps = Parameters<typeof NavigatorToggle>[0];
type TreeProps = Parameters<typeof FileTree>[0];

/** 文件页与预览旁导航器共用的接线：这段对话的来源、工作文件夹，和官方组件要的那套属性 */
function useFilesWiring(conversationId: string) {
  const files = useBrowsableFiles(conversationId);
  const folderSource = files?.folder ?? noFolder;
  const folder = useSyncExternalStore(folderSource.subscribe, () => folderSource.get(conversationId));
  const page = pageOf(conversationId);
  const live = useWorkspaceLive(conversationId);
  // 官方从会话列表取这段会话的工作目录（selectSessionDirectory 先看投影、再看 cwd）
  const sessions = useMemo(
    () => ({
      projectionsBySession: {},
      byId: folder === undefined ? {} : { [conversationId]: { cwd: folder } },
    }),
    [conversationId, folder],
  );
  const shared = useMemo(() => {
    const useSessions = <R,>(selector: (state: typeof sessions) => R): R => selector(sessions);
    const renderFactorySlot = (name: string, props: object): ReactNode => {
      if (name === 'sidebar.files.navigator') {
        const navigator = <FileNavigator {...({ ...base, ...props } as unknown as NavigatorProps)} />;
        // 官方内容区是横排的：要说明时包一层竖排，说明在上、目录树在下；平时照官方直接放导航器
        if (live !== false) return navigator;
        return (
          <div className="kw-files-recycled">
            <p className="kw-secondary kw-files-recycled-note">{RECYCLED_NOTE}</p>
            {navigator}
          </div>
        );
      }
      if (name === 'sidebar.files.tree') {
        return <FileTree {...({ t: filesT, useFactorySlot, ...props } as unknown as TreeProps)} />;
      }
      return null;
    };
    const base = { ...page, useSessions, renderFactorySlot, renderSlot: noSlot };
    return base;
  }, [page, sessions, live]);
  return { files, shared };
}

export function FilesPage({
  conversationId,
  useTabInfo,
}: {
  readonly conversationId: string;
  readonly useTabInfo: unknown;
}) {
  const { files, shared } = useFilesWiring(conversationId);
  if (files === undefined) {
    return <Empty title="这段对话还没有工作文件" description="对话里生成或改过的文件会出现在这里。" />;
  }
  return <FilesBody {...({ ...shared, useTabInfo } as unknown as FilesBodyProps)} />;
}

/**
 * 文件预览旁的导航器（官方 NavigatorToggle 与 page=false 的 FileNavigator，照官方文件预览 PreviewFrame 的两个位置）：
 * 开关放在预览头部末端（NavigatorToggleFor），目录树在正文右边、标出当前文件（NavigatorBeside）；在树上点别的文件，
 * 就在这个标签里换过去（官方 replaceTab）。这段对话列不出工作文件夹（来源没给 list）时两样都没有。
 */
export function NavigatorToggleFor({
  conversationId,
  useTabInfo,
}: {
  readonly conversationId: string;
  readonly useTabInfo: UseSidebarRightTabInfo;
}) {
  const { files, shared } = useFilesWiring(conversationId);
  if (files === undefined) return null;
  return <NavigatorToggle {...({ ...shared, useTabInfo } as unknown as ToggleProps)} />;
}

/** 目录树包在带 data-slot-factory 的一层里（官方插槽运行时给工厂组件包的那层），正文那一行的样式按它认导航器 */
export function NavigatorBeside({
  conversationId,
  useTabInfo,
}: {
  readonly conversationId: string;
  readonly useTabInfo: UseSidebarRightTabInfo;
}) {
  const { files, shared } = useFilesWiring(conversationId);
  const { tab } = useTabInfo();
  const onOpen = useCallback(
    (address: string) => tab.actions.openResource(address, { replaceTab: true }),
    [tab.actions],
  );
  if (files === undefined) return null;
  return (
    <div data-slot-factory="sidebar.files.navigator" className="kw-file-tab-navigator">
      <FileNavigator {...({ ...shared, useTabInfo, page: false, onOpen } as unknown as NavigatorProps)} />
    </div>
  );
}
