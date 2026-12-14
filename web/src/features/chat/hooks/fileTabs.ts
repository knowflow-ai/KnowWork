/**
 * 对话右边那栏打开的文件（标签），照 DSH 官方右侧栏（@deepseek-ai/dsh-client-ui-sidebar-right 0.2.3-alpha.2 的 store）：
 * - 按对话各记各的：切到别的对话再回来，标签还在；
 * - 收起这一栏不关标签，展开回来照旧；只有把最后一个标签关掉才清空，这一栏跟着收起；
 * - 记在这台浏览器的 localStorage（键 `kw.file-tabs.v1.<对话>`，同官方按会话一个键）：刷新页面后恢复打开了哪些、
 *   当前是哪个、展开着没有；只记文件位置，不记内容。读出来先校验，形状不对的整份不要。取不到（隐私模式、存储被禁）就只在本页有效。
 * 开在哪、关掉以后切到哪照 ui/docTabList.ts。
 * 标签除了文件还可以是插件界面（features/plugin-ui，照官方右侧栏插件的视图和文件标签排在同一条上）：记插件编号与界面编号，
 * 标题、内容按这段对话现在能用的插件界面现取，插件停用了的这个标签就不显示。
 * 也可以是扩展登记的视图（插槽 chat.pane，例如一次运行的进度）：记视图的键、扩展自己的那一项和标签上的字，扩展卸了的不显示。
 */
import { useCallback, useMemo } from 'react';
import { create } from 'zustand';
import { closeDocTabs, openDocTab } from '../../../ui/docTabList';
import type { FileTarget } from '../components/fileLinks';

/** 插件界面的标签：哪个插件（上传插件的编号）的哪个界面 */
export interface PluginTarget {
  readonly plugin: string;
  readonly ui: string;
}

/** 扩展登记的视图的标签（插槽 chat.pane）：哪种视图（key）、扩展自己的那一项（例如一次运行）、标签上写什么 */
export interface ExtensionTarget {
  readonly pane: string;
  readonly id: string;
  readonly title: string;
}

/** 右边那栏的一个标签：文件、插件界面或扩展的视图 */
export type PaneTarget = FileTarget | PluginTarget | ExtensionTarget;

export const isPluginTarget = (target: PaneTarget): target is PluginTarget => 'plugin' in target;
export const isExtensionTarget = (target: PaneTarget): target is ExtensionTarget => 'pane' in target;
export const isFileTarget = (target: PaneTarget): target is FileTarget => 'path' in target;

/** 插件界面标签的编号；文件的就是路径（路径以 / 或盘符开头，不会撞上） */
export const pluginTabId = (plugin: string, ui: string) => `plugin:${plugin}:${ui}`;

/** 扩展视图标签的编号 */
export const extensionTabId = (pane: string, id: string) => `pane:${pane}:${id}`;

export const tabIdOf = (target: PaneTarget) =>
  isPluginTarget(target)
    ? pluginTabId(target.plugin, target.ui)
    : isExtensionTarget(target)
      ? extensionTabId(target.pane, target.id)
      : target.path;

export interface FileTabs {
  readonly items: readonly PaneTarget[];
  readonly activeId: string | undefined;
  /** 这一栏展开着没有（收起时标签还在） */
  readonly expanded: boolean;
}

export const NO_FILE_TABS: FileTabs = { items: [], activeId: undefined, expanded: false };

/** 一个对话最多记多少个标签：存储里的超过这个数不认 */
const MAX_TABS = 50;
const MAX_PATH = 4096;

const keyOf = (conversationId: string) => `kw.file-tabs.v1.${conversationId}`;
const MAX_ID = 200;

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID;

function targetOf(value: unknown): PaneTarget | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { path, line, plugin, ui, pane, id, title } = value as {
    path?: unknown;
    line?: unknown;
    plugin?: unknown;
    ui?: unknown;
    pane?: unknown;
    id?: unknown;
    title?: unknown;
  };
  if (plugin !== undefined || ui !== undefined) return isId(plugin) && isId(ui) ? { plugin, ui } : undefined;
  if (pane !== undefined || id !== undefined)
    return isId(pane) && isId(id) && isId(title) ? { pane, id, title } : undefined;
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH) return undefined;
  if (line === undefined) return { path };
  return Number.isSafeInteger(line) && (line as number) > 0 ? { path, line: line as number } : undefined;
}

/** 存储里的一份：形状不对、有重复、当前标签不在里面的整份不认 */
export function parseFileTabs(raw: string | null): FileTabs {
  if (raw === null) return NO_FILE_TABS;
  try {
    const value = JSON.parse(raw) as { items?: unknown; activeId?: unknown; expanded?: unknown };
    if (!Array.isArray(value.items) || value.items.length === 0 || value.items.length > MAX_TABS)
      return NO_FILE_TABS;
    const items = value.items.map(targetOf);
    if (items.some((item) => item === undefined)) return NO_FILE_TABS;
    const targets = items as PaneTarget[];
    if (new Set(targets.map(tabIdOf)).size !== targets.length) return NO_FILE_TABS;
    const activeId = targets.some((item) => tabIdOf(item) === value.activeId)
      ? (value.activeId as string)
      : tabIdOf(targets[0]!);
    return { items: targets, activeId, expanded: value.expanded === true };
  } catch {
    return NO_FILE_TABS;
  }
}

function load(conversationId: string): FileTabs {
  try {
    return parseFileTabs(window.localStorage.getItem(keyOf(conversationId)));
  } catch {
    return NO_FILE_TABS;
  }
}

function save(conversationId: string, tabs: FileTabs): void {
  try {
    if (tabs.items.length === 0) window.localStorage.removeItem(keyOf(conversationId));
    else window.localStorage.setItem(keyOf(conversationId), JSON.stringify(tabs));
  } catch {
    // 存不下就只在本页有效
  }
}

interface FileTabsStore {
  readonly byConversation: Readonly<Record<string, FileTabs>>;
  readonly update: (conversationId: string, change: (tabs: FileTabs) => FileTabs) => void;
}

export const useFileTabsStore = create<FileTabsStore>((set, get) => ({
  byConversation: {},
  update: (conversationId, change) => {
    const next = change(get().byConversation[conversationId] ?? load(conversationId));
    save(conversationId, next);
    set({ byConversation: { ...get().byConversation, [conversationId]: next } });
  },
}));

/** 这段对话的标签与改它的几个动作 */
export function useFileTabs(conversationId: string) {
  const stored = useFileTabsStore((state) => state.byConversation[conversationId]);
  const update = useFileTabsStore((state) => state.update);
  const tabs = useMemo(() => stored ?? load(conversationId), [stored, conversationId]);
  const change = useCallback(
    (fn: (current: FileTabs) => FileTabs) => update(conversationId, fn),
    [update, conversationId],
  );
  const actions = useMemo(
    () => ({
      /** 打开一个文件或插件界面：放进标签（已开着就切过去），展开这一栏 */
      open: (target: PaneTarget) =>
        change((current) => ({ ...openDocTab(current, target, tabIdOf), expanded: true })),
      /** 关掉这几个；关光了这一栏收起 */
      close: (ids: readonly string[]) =>
        change((current) => {
          const next = closeDocTabs(current, ids, tabIdOf);
          return { ...next, expanded: next.items.length > 0 && current.expanded };
        }),
      select: (id: string) => change((current) => ({ ...current, activeId: id })),
      /** 收起这一栏，标签留着 */
      collapse: () => change((current) => ({ ...current, expanded: false })),
      /** 展开这一栏（有标签才展开） */
      expand: () => change((current) => ({ ...current, expanded: current.items.length > 0 })),
    }),
    [change],
  );
  return { tabs, ...actions };
}
