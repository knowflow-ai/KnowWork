/**
 * 插件页面现在是什么样：官方运行环境起来没有、登记了哪些左栏入口、整页、右侧标签，哪些插件没能起来。
 * 运行环境（runtime.ts，连同官方控件库）只有真有插件页面时才下载，页面其他地方只认这里，不直接引它。
 */
import { create } from 'zustand';
import type { ComponentType } from 'react';

/** 开放给插件的官方插槽 */
export type PluginSlot = 'sidebar.panellist' | 'main' | 'sidebar.right.pane.tab';

export interface PluginMenu {
  /** 插件给这个入口起的编号，也是整页的地址：/p/<编号> */
  readonly id: string;
  readonly label: string;
  /** 没有显式菜单配置时只在插件页列出 */
  readonly defaultHidden?: boolean;
  readonly onDevice?: boolean;
}

export interface PlaceProps {
  readonly slot: PluginSlot;
  readonly entryKey: string;
  /** 交给插件组件的属性 */
  readonly given?: Readonly<Record<string, unknown>>;
  readonly hookContext?: unknown;
}

/** 一个插件有哪些界面：page 是整页的编号（/p/<编号>），pane 是右侧标签的编号 */
export interface PluginViews {
  readonly page?: string;
  readonly pane?: string;
}

interface PluginPagesState {
  /** 还没问到有哪些插件页面，或正在加载 */
  readonly loading: boolean;
  readonly menus: readonly PluginMenu[];
  readonly mains: readonly string[];
  readonly panes: readonly string[];
  /** 各插件（编号）有哪些界面；页面代码还没加载的不在里面 */
  readonly views: Readonly<Record<string, PluginViews>>;
  /** 没能起来的插件：给人看的名字、原因 */
  readonly failures: readonly { readonly title: string; readonly reason: string }[];
  /** 在这个位置画插件登记的内容；运行环境没起来时没有 */
  readonly Place?: ComponentType<PlaceProps>;
}

export const EMPTY: PluginPagesState = {
  loading: true,
  menus: [],
  mains: [],
  panes: [],
  views: {},
  failures: [],
};

export const usePluginPages = create<PluginPagesState>(() => EMPTY);

/** 整个运行环境没能起来（下载断了等）：打开插件页面的人看得到原因 */
export const notLoaded = (error: unknown) =>
  usePluginPages.setState({
    loading: false,
    failures: [
      {
        title: '插件页面',
        reason: `没能加载，请刷新重试（${error instanceof Error ? error.message : String(error)}）`,
      },
    ],
  });

/** 点了「使用」最多等页面代码这么久；再久（下载不动、页面坏了）就当它没有界面 */
const VIEW_WAIT_MS = 8_000;

/** 这个插件登记了哪些界面；页面代码还在加载（刚打开网页、刚装上）就等它加载完 */
export function loadedViews(id: string): Promise<PluginViews | undefined> {
  const now = usePluginPages.getState().views[id];
  if (now) return Promise.resolve(now);
  return new Promise((resolve) => {
    const finish = (views: PluginViews | undefined) => {
      clearTimeout(timer);
      stop();
      resolve(views);
    };
    const timer = setTimeout(() => finish(undefined), VIEW_WAIT_MS);
    const stop = usePluginPages.subscribe(({ views }) => {
      if (views[id]) finish(views[id]);
    });
  });
}

export const pluginPath = (id: string) => `/p/${encodeURIComponent(id)}`;
