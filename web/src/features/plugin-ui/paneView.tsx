/**
 * 右侧标签里的一个插件界面（chat/hooks/useFileLinks 的 PaneViews.view）：标签名、图标、内容，标签条右端一个「全屏」；
 * 插件停用了、界面没了就没有
 */
import { Plugin } from '@openai/apps-sdk-ui/components/Icon';
import type { PluginTarget } from '../chat/hooks/paneTargets';
import { fullscreenKey } from './fullscreen';
import { FullscreenButton, PluginPanel } from './PluginViews';
import type { PluginSurface } from './surface';

export function pluginPaneView(surface: PluginSurface | undefined, target: PluginTarget) {
  const plugin = surface?.plugins.find((item) => item.id === target.plugin);
  const ui = plugin?.ui.find((item) => item.id === target.ui);
  if (!surface || !plugin || !ui) return undefined;
  return {
    name: ui.title,
    icon: <Plugin />,
    actions: <FullscreenButton id={fullscreenKey(plugin.id, ui.id)} />,
    content: <PluginPanel surface={surface} plugin={plugin} ui={ui} />,
  };
}
