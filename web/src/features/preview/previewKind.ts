/**
 * 文件怎么预览（照 DSH 官方预览的组合）：
 * - Word（.docx）在浏览器里直接渲染原件（docx-preview），保留原来的样式，知识库引用按段落整段高亮；
 * - 旧格式 Word、PPT 由后端在沙箱里转成 PDF，和 PDF 一起交给 PDF 阅读器（知识库里的 .doc 入库时转成了 docx，
 *   调用方给 docxUrl，按 Word 渲染，见 FilePreview）；
 * - 表格在浏览器里按工作表渲染；HTML 在隔离的 iframe 里渲染；Markdown、文本、图片直接渲染；
 * - 代码（官方认得后缀的那些语言）用官方查看器，txt 没有语言，按纯文本；
 * - 其余类型只给下载。
 */
import { CODE_HIGHLIGHT_EXTENSIONS } from '../../official/primitives';

export type PreviewKind = 'pdf' | 'docx' | 'sheet' | 'html' | 'markdown' | 'text' | 'image' | 'none';

const CONVERTED = ['doc', 'odt', 'rtf', 'ppt', 'pptx', 'odp', 'pdf'];
const SHEETS = ['xlsx', 'xls', 'csv', 'tsv', 'ods'];
const TEXTS = ['txt'];
const IMAGES = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];

/** 编辑器能开的格式：Word、Excel、PowerPoint（旧格式、知识库转出来的 Word 只读预览），不看来源给不给编辑 */
const EDITABLE = ['docx', 'xlsx', 'pptx'];

export function isEditableFormat(name: string): boolean {
  return EDITABLE.includes(extensionOf(name));
}

export function extensionOf(name: string): string {
  return name.includes('.') ? (name.split('.').pop()?.toLowerCase() ?? '') : '';
}

/** 官方查看器认得的语言（按后缀） */
export function isCodeFile(name: string): boolean {
  return CODE_HIGHLIGHT_EXTENSIONS.includes(extensionOf(name));
}

export function previewKindOf(name: string): PreviewKind {
  const ext = extensionOf(name);
  if (ext === 'docx') return 'docx';
  if (CONVERTED.includes(ext)) return 'pdf';
  if (SHEETS.includes(ext)) return 'sheet';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (IMAGES.includes(ext)) return 'image';
  if (TEXTS.includes(ext) || isCodeFile(name)) return 'text';
  return 'none';
}

/** PDF 阅读器取哪里：Word、PPT 取预览接口（服务端转换后的 PDF），PDF 原件也走它（原样返回）。 */
export function pdfSource(url: string): string {
  return `${url}/preview`;
}
