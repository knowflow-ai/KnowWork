/**
 * 哪个插件界面在全屏：标签条上的「全屏」按钮（paneView.tsx）和界面自己要全屏（桥的 ui/request-display-mode）都改这里，
 * 右侧标签里的那个界面（PluginViews.tsx）看到是自己就铺一层全屏。同一时间只有一个。
 */
import { create } from 'zustand';

interface FullscreenState {
  /** 全屏中的界面：「插件编号/界面编号」 */
  readonly key?: string;
  readonly open: (key: string) => void;
  readonly close: () => void;
}

export const useFullscreen = create<FullscreenState>((set) => ({
  open: (key) => set({ key }),
  close: () => set({ key: undefined }),
}));

export const fullscreenKey = (pluginId: string, uiId: string) => `${pluginId}/${uiId}`;
