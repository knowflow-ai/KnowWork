/**
 * 右侧工作区里不是文件的标签：插件界面（features/plugin-ui）、扩展登记的视图（插槽 chat.pane，例如一次运行的进度）。
 * 文件标签的目标是 FileTarget（components/fileLinks）。打开都经 features/workspace-pane。
 */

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

export const isExtensionTarget = (target: PluginTarget | ExtensionTarget): target is ExtensionTarget =>
  'pane' in target;
