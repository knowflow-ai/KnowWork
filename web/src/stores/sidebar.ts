/**
 * 使用端侧栏收起与否：收起后是一条只有图标的窄栏。只记在本浏览器里，取不到（隐私模式、存储被禁）时展开。
 * 窗口窄于 768px 时左栏是抽屉（照官方 dsh-client-ui-layout 0.2.3-alpha.4 的 SIDEBAR_DRAWER_BREAKPOINT）：平时整列藏起来，
 * 打开时盖在页面上；抽屉开没开单独记（官方的 narrowExpanded），不记进浏览器，也不改宽屏时的收起选择，变宽了就关。
 */
import { create } from 'zustand';

const KEY = 'kw.sidebarCollapsed';

/** 窄于这个宽度左栏是抽屉（官方 SIDEBAR_DRAWER_BREAKPOINT = 768，判断是 viewport < 768） */
export const NARROW_QUERY = '(max-width: 767.98px)';

function narrowNow(): boolean {
  try {
    return window.matchMedia(NARROW_QUERY).matches;
  } catch {
    return false;
  }
}

function load(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

function save(collapsed: boolean): void {
  try {
    window.localStorage.setItem(KEY, collapsed ? '1' : '0');
  } catch {
    // 存不下就只在本页有效
  }
}

interface SidebarState {
  /** 用户自己选的（记在本浏览器里） */
  readonly collapsed: boolean;
  /**
   * 页面暂时收起（照 ChatGPT Canvas：文档并排打开在对话右边时收起侧栏给两栏腾地方），不改用户的选择，关掉文档就恢复。
   * 显示时按 collapsed 或 folded 算
   */
  readonly folded: boolean;
  /** 窗口窄（左栏是抽屉） */
  readonly narrow: boolean;
  /** 抽屉开着；只在窄的时候有意义 */
  readonly drawerOpen: boolean;
  /** 收起或展开；窄的时候是开关抽屉 */
  readonly toggle: () => void;
  readonly fold: (folded: boolean) => void;
  readonly setNarrow: (narrow: boolean) => void;
  readonly closeDrawer: () => void;
}

export const useSidebar = create<SidebarState>((set, get) => ({
  collapsed: load(),
  folded: false,
  narrow: narrowNow(),
  drawerOpen: false,
  toggle: () => {
    if (get().narrow) {
      set({ drawerOpen: !get().drawerOpen });
      return;
    }
    // 暂时收起时点展开：只取消这次暂时收起，用户自己的选择不动
    if (get().folded) {
      set({ folded: false });
      return;
    }
    const collapsed = !get().collapsed;
    save(collapsed);
    set({ collapsed });
  },
  fold: (folded) => set({ folded }),
  setNarrow: (narrow) => {
    if (get().narrow !== narrow) set({ narrow, drawerOpen: false });
  },
  closeDrawer: () => {
    if (get().drawerOpen) set({ drawerOpen: false });
  },
}));
