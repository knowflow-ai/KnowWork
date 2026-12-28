/**
 * 预览文件的几样判断（FilePreview 与右侧工作区的文件标签 workspace-pane/FileTab 共用）：按哪种阅读器看、缓存键、哪些阅读器
 * 铺满不留边、服务端说文件不在了，以及头部的文件操作什么时候收起。单独一个文件放（组件文件只导出组件，热更新才生效）。
 */
import { useState } from 'react';
import { ApiError } from '../../api/http';
import type { PreviewFile } from './FilePreview';
import type { PreviewLocate } from './locate';
import { extensionOf, isCodeFile, previewKindOf, type PreviewKind } from './previewKind';

/** 按哪种阅读器看：带转好的 docx 按 Word；PDF 阅读器要么是 PDF 原件、要么来源给了转成的 PDF，否则看不了 */
export function kindOf(file: PreviewFile): PreviewKind {
  if (file.docx) return 'docx';
  const kind = previewKindOf(file.name);
  return kind === 'pdf' && !file.pdf && extensionOf(file.name) !== 'pdf' ? 'none' : kind;
}

/** 这个文件读出来的字节在缓存里的键（前缀）：重新载入时按它作废 */
export const previewKeyOf = (fileId: string) => ['file-preview', fileId] as const;

/**
 * 用不用官方代码查看器：代码文件，和文件标签里选了「代码」看原文的（Markdown、HTML）。带引用定位的不用：
 * 引用要标出那几个字，官方查看器只能标一整行，仍按纯文本标（TextView）
 */
export function showsCode(file: PreviewFile, source = false, locate?: PreviewLocate): boolean {
  if (locate?.type === 'text') return false;
  const kind = kindOf(file);
  return isCodeFile(file.name) && (kind === 'text' || (source && (kind === 'markdown' || kind === 'html')));
}

/** 铺满不留边的阅读器（它们自己滚）：PDF、Word、网页、代码 */
export function fillsFrame(file: PreviewFile, source = false, locate?: PreviewLocate): boolean {
  if (showsCode(file, source, locate)) return true;
  return !source && ['pdf', 'docx', 'html'].includes(kindOf(file));
}

/**
 * 服务端说文件本身不在了（已随执行环境回收、内容不可用 410，找不到 404）：下载拿的是同一份，也拿不到，不给下载。
 * 别的失败（转换失败、暂时读不了）原件可能还在，照旧给下载。
 */
export function isFileGone(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 410);
}

/** 头部的文件操作：正文报告文件不在了就收起；按文件记，换一个文件自动复位 */
export function useHeaderActions(file: PreviewFile | undefined) {
  const [goneId, setGoneId] = useState<string>();
  const actions = file !== undefined && goneId !== file.id ? file.actions : undefined;
  return [actions, setGoneId] as const;
}
