/** 预置插件自己的设置，显示在管理页的插件详情里；有哪些在 settings.ts 登记。 */
import { SETTINGS } from './settings';

export function PluginSettings({ pluginKey }: { readonly pluginKey: string }) {
  const Settings = SETTINGS[pluginKey];
  return Settings ? <Settings /> : null;
}
