/**
 * 文件标签的「看法」（官方文件预览头部的打开方式菜单，dsh-client-ui-sidebar-documentpreview 0.2.3-alpha.4）：一个文件有
 * 几种看法时头部给一个菜单。官方 Markdown、HTML 各有自己的渲染器和「代码」两种；纯文本只有「代码」，不给菜单；
 * PDF、Word、表格、图片只有我们自己的阅读器。名字照官方（markdown 的 viewer.label、html 的 title、code 的 title，
 * 登记在 runtime-host/official-copies.json）。
 * 「代码」在我们这里是按原文显示（TextView），能开关自动换行。
 */
import type { PreviewKind } from './previewKind';

export interface PreviewView {
  readonly id: 'rendered' | 'source';
  readonly title: string;
}

const SOURCE: PreviewView = { id: 'source', title: '代码' };

export function previewViewsOf(kind: PreviewKind): readonly PreviewView[] {
  if (kind === 'markdown') return [{ id: 'rendered', title: 'Markdown' }, SOURCE];
  if (kind === 'html') return [{ id: 'rendered', title: 'HTML' }, SOURCE];
  if (kind === 'text') return [SOURCE];
  return [];
}
