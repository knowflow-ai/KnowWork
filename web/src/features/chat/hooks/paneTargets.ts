/** 右侧工作区里扩展登记的视图（插槽 chat.pane）：哪种视图（key）、扩展自己的那一项（例如一次运行）、标签上写什么 */
export interface ExtensionTarget {
  readonly pane: string;
  readonly id: string;
  readonly title: string;
}
