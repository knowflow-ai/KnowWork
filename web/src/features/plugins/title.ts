/** 插件给人看的名字：作者写的标题，没写用包名 */
export const pluginTitle = (plugin: { readonly title: string; readonly name: string }): string =>
  plugin.title || plugin.name;
