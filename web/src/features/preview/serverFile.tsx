/**
 * 服务端的文件（产物、知识库文档）交给预览抽屉：地址包成「怎么读」，顶部给「下载」。
 * 抽屉只认函数（FilePreview.tsx），本机会话里的文件由对话的来源给自己的读法与「打开」，两边走同一个抽屉。
 */
import { ButtonLink } from '@openai/apps-sdk-ui/components/Button';
import { Download } from '@openai/apps-sdk-ui/components/Icon';
import { requestBytes } from '../../api/http';
import type { PreviewFile } from './FilePreview';
import { pdfSource } from './previewKind';

export interface ServerFileUrls {
  readonly name: string;
  /** 阅读器取文件内容的地址 */
  readonly url: string;
  /** 未指定时沿用阅读地址。传 null 时不提供下载操作。 */
  readonly downloadUrl?: string | null;
  /** PDF 阅读器取哪里；不给就是 url 后面接 /preview（产物预览接口：Word、PPT 转成的 PDF，PDF 原件原样） */
  readonly pdfUrl?: string;
  /** 给了就按 Word 渲染这里的 docx：知识库入库时把旧格式 Word（.doc）转成了 docx */
  readonly docxUrl?: string;
}

export function serverFile({ name, url, pdfUrl, docxUrl, downloadUrl = url }: ServerFileUrls): PreviewFile {
  const pdf = pdfUrl ?? pdfSource(url);
  return {
    name,
    id: url,
    read: (signal) => requestBytes(url, signal),
    pdf: (signal) => requestBytes(pdf, signal),
    pdfRangeUrl: pdf,
    ...(docxUrl ? { docx: (signal?: AbortSignal) => requestBytes(docxUrl, signal) } : {}),
    actions:
      downloadUrl === null ? undefined : (
        <ButtonLink as="a" href={downloadUrl} download={name} color="secondary" variant="outline" size="sm">
          <Download />
          下载
        </ButtonLink>
      ),
  };
}
