/**
 * 右侧工作区（停靠面板）：直接用官方 dsh-client-ui-sidebar-right 的标签类型登记表、控制器（打开、关闭、分栏、浮窗、全屏、
 * 展开收起，规则全在官方）、每段会话一份的停靠面 store（官方自己存浏览器，键 dsh.sidebar-right.v1.<会话>）和停靠引擎。
 * 这里只是接线，照官方入口（@deepseek-ai/dsh-client-ui-sidebar-right 0.4.0-rc.1 src/client/index.ts 的 apply）去掉 cordis：
 * 建登记表和控制器、每段对话的 store 交给控制器跟着、登记标签菜单（关闭、关闭其他、关闭右侧）。
 * 我们的几种标签：开始页（官方）、文件页（官方，FilesPage.tsx）、文件（预览或编辑，地址同官方 dsh-resource://file/…）、
 * 扩展登记的视图（插槽 chat.pane）；插件的标签由插件自己往同一张登记表里登记（features/plugin-pages）。
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit/client';
import { createSidebarRightController } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/service.ts';
import { SidebarRightTabRegistry } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-registry.ts';
import { createSidebarRightStore } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/stores.ts';
import { defaultSeed } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/contract/seed.ts';
import { guideDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tabs/guide/definition.ts';
import {
  closeWithPaneFocus,
  openWithPaneFocus,
} from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/close-focus.ts';
import { zh } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/locales.ts';
import { clearSidebarLayout } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/persistence.ts';
import { zh as filesZh } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/locales.ts';
import {
  FILES_ID,
  FILES_KIND,
  filesDefinition,
} from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/definition.tsx';
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path';
import { contextMenus } from '../../official/contextMenu';
import { translator } from '../../official/locale';
import { bindStore, type BoundStore } from '../../official/store';
import { fileAddressIn } from './workspaceFiles';

export const paneT = translator(zh as Record<string, string>);

/** 文件页的文案：官方说「会话」「工作区」，我们说「对话」「工作文件夹」 */
export const filesT = translator(filesZh as Record<string, string>, {
  'shortcut.noSession': '请先打开一段对话',
  'guide.title': '工作文件',
  'guide.description': '浏览这段对话工作文件夹里的文件',
  noWorkspace: '这段对话还没有工作文件夹。',
});

/** 官方登记表要的上下文只用到 effect：登记立刻生效，交回撤销 */
const context = {
  effect(run: () => (() => void) | void) {
    const dispose = run();
    return () => (typeof dispose === 'function' ? dispose() : undefined);
  },
};

export const tabs = new SidebarRightTabRegistry(
  context as unknown as ConstructorParameters<typeof SidebarRightTabRegistry>[0],
);

let autoFullscreen = false;
/** 窄于 768px 时官方自动全屏，开标签前要知道 */
export const reportAutoFullscreen = (value: boolean) => {
  autoFullscreen = value;
};

const created = createSidebarRightController(
  tabs,
  () => undefined,
  {
    autoFullscreen: () => autoFullscreen,
    openWithFocus: (sessionId, open) => openWithPaneFocus(document, sessionId, open),
    closeWithFocus: (sessionId, paneId, close) => closeWithPaneFocus(document, sessionId, paneId, close),
  },
  // 官方在后台打开标签时留住那段对话的画面用（桌面版浏览器）；我们没有后台打开，不用留
  () => () => undefined,
);
export const controller = created.controller;
export const { show, measure } = created;

/**
 * 切到这段对话时右侧工作区该是什么样（官方入口的 present）：按存下来的布局直接给，第一次画出来就是目标布局，
 * 不先画成收起、再展开
 */
export function arrivingPresentation(conversationId: string) {
  const layout = created.recorded(conversationId as unknown as SessionId);
  if (layout?.expanded !== true) return { shown: false, track: false, fullscreen: false };
  return {
    shown: true,
    track: !autoFullscreen,
    fullscreen: autoFullscreen || layout.mode === 'fullscreen',
  };
}

type Handle = ReturnType<typeof createSidebarRightStore>;
type Instance = ReturnType<Handle['create']>;
const handle = createSidebarRightStore(() => defaultSeed(tabs));
/** 每段对话一份：bound 给组件用；instance 是官方实例，忘掉时要用它的 clearPersisted（bindStore 包出来的没有） */
const surfaces = new Map<
  string,
  {
    readonly bound: BoundStore<ReturnType<Instance['getSnapshot']>, Instance['actions']>;
    readonly instance: Instance;
  }
>();

/** 这段对话的停靠面 store（第一次用时建、交给控制器跟着；之后一直是这一份） */
export function surfaceOf(conversationId: string) {
  const known = surfaces.get(conversationId);
  if (known !== undefined) return known.bound;
  const instance = handle.create(conversationId);
  created.adopt(conversationId as unknown as SessionId, instance);
  const bound = bindStore({ create: () => instance });
  surfaces.set(conversationId, { bound, instance });
  return bound;
}

/** 测试之间清空：每段对话的停靠面重新建（浏览器存储由测试自己清） */
export function resetPanes(): void {
  for (const conversationId of [...surfaces.keys()]) {
    created.forget(conversationId as unknown as SessionId);
    surfaces.delete(conversationId);
  }
}

/**
 * 对话删了：忘掉它的停靠面，浏览器里存的那份也清掉（官方实例的 clearPersisted）。这台浏览器上没打开过的（不在 surfaces 里）
 * 也可能存着，同样清
 */
export function forgetSurface(conversationId: string): void {
  const known = surfaces.get(conversationId);
  if (known !== undefined) {
    created.forget(conversationId as unknown as SessionId);
    surfaces.delete(conversationId);
  }
  clearSidebarLayout(conversationId);
}

// 标签地址（官方要求资源地址以 dsh-resource:// 开头，按地址认领标签类型）；文件用官方的写法，
// 回答里的文件链接、文件页的树、以后官方的文件链接打开的都是同一个地址
const FILE = 'dsh-resource://file/';
const VIEW = 'dsh-resource://kw-view/';
export { FILES_ID, FILES_KIND };
export const FILE_KIND = 'kw-file';
export const VIEW_KIND = 'kw-view';
const FILE_TAB = 'kw/file';
const VIEW_TAB = 'kw/view';
/** 正文按地址给的标签类型：文件、扩展视图 */
export const ADDRESSED_TABS: readonly string[] = [FILE_TAB, VIEW_TAB];

export const fileAddress = fileAddressIn;
export const viewAddress = (pane: string, id: string, title: string) =>
  `${VIEW}${encodeURIComponent(pane)}/${encodeURIComponent(id)}?title=${encodeURIComponent(title)}`;

const after = (address: string, prefix: string) =>
  address.startsWith(prefix) ? address.slice(prefix.length) : undefined;
export function pathOfAddress(address: string): string | undefined {
  return parseFileAddress(address)?.path;
}
export function viewOfAddress(
  address: string,
): { readonly pane: string; readonly id: string; readonly title: string } | undefined {
  const rest = after(address, VIEW);
  if (rest === undefined) return undefined;
  const [where, query = ''] = rest.split('?');
  const [pane, id] = (where ?? '').split('/');
  if (!pane || !id) return undefined;
  return {
    pane: decodeURIComponent(pane),
    id: decodeURIComponent(id),
    title: new URLSearchParams(query).get('title') ?? '',
  };
}
const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

tabs.register(guideDefinition(paneT as never));
tabs.register(filesDefinition(filesT as never));
tabs.register({
  id: FILE_TAB,
  kind: FILE_KIND,
  priority: 'builtin',
  multiple: true,
  keepMounted: true,
  patterns: [`${FILE}**`],
  title: (address) => baseName(pathOfAddress(address) ?? address),
});
tabs.register({
  id: VIEW_TAB,
  kind: VIEW_KIND,
  priority: 'builtin',
  multiple: true,
  keepMounted: true,
  patterns: [`${VIEW}**`],
  title: (address) => viewOfAddress(address)?.title || '视图',
});

// 标签的右键菜单：关闭、关闭其他、关闭右侧（照官方入口登记的那一份）
contextMenus.register({
  id: 'sidebar.close',
  target: 'tab',
  order: 100,
  resolve: ({ sessionId, paneId, tab }) => {
    const tabId = tab.id;
    const listed = controller.menuTabs(sessionId, paneId, tabId);
    if (!listed.close && listed.all.length === 0) return [];
    const closeMany = (ids: readonly TabId[]) => {
      for (const id of ids) {
        if (controller.menuTabs(sessionId, paneId, tabId).all.includes(id)) controller.closeIn(sessionId, id);
      }
    };
    return [
      {
        id: 'close',
        commandId: 'page.close',
        icon: { key: 'sidebar.close' },
        label: paneT('menu.close'),
        disabled: !listed.close,
        run: () => {
          if (controller.menuTabs(sessionId, paneId, tabId).close) controller.closeIn(sessionId, tabId);
        },
      },
      {
        id: 'others',
        label: paneT('menu.closeOthers'),
        disabled: listed.all.length === 0,
        run: () => closeMany(listed.all),
      },
      ...(listed.right.length === 0
        ? []
        : [{ id: 'right', label: paneT('menu.closeRight'), run: () => closeMany(listed.right) }]),
    ] as never;
  },
});

/** 在这段对话的右侧工作区打开（官方 openResourceIn / openTabIn：同一个再开就聚焦已有的那个、在屏幕上就闪一下） */
const sid = (conversationId: string) => {
  surfaceOf(conversationId);
  return conversationId as unknown as SessionId;
};
export const openFileIn = (conversationId: string, path: string) =>
  controller.openResourceIn(sid(conversationId), fileAddress(conversationId, path));
/** 打开插件的右侧标签：tabId 是它在登记表里的编号（插件页面 store 的 views.pane） */
export const openPluginTabIn = (conversationId: string, tabId: string) =>
  controller.openTabIn(sid(conversationId), tabs.entries().find(({ id }) => id === tabId)?.kind ?? tabId);
export const openViewIn = (conversationId: string, pane: string, id: string, title: string) =>
  controller.openResourceIn(sid(conversationId), viewAddress(pane, id, title));
export const openFilesPageIn = (conversationId: string) =>
  controller.openTabIn(sid(conversationId), FILES_KIND);
