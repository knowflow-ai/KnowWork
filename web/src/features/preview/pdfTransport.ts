import { getDocument, PDFDataRangeTransport } from './pdfjs';
import { PDF_CHUNK_SIZE, pdfChunk, type PdfData, type PdfStart } from './pdfRanges';

/** PDF.js 自己决定缺哪一段；取消预览时一并中断网络读取。 */
class PreviewTransport extends PDFDataRangeTransport {
  private readonly lifetime = new AbortController();
  private readonly source: PdfStart;
  private readonly failed: () => void;
  constructor(source: PdfStart, failed: () => void) {
    super(source.total, new Uint8Array(source.initial.slice(0)), true);
    this.source = source;
    this.failed = failed;
  }

  override requestDataRange(begin: number, end: number) {
    const { signal } = this.lifetime;
    void pdfChunk(this.source, begin, end, signal)
      .then((chunk) => {
        if (!signal.aborted) this.onDataRange(begin, chunk);
      })
      .catch(() => {
        if (!signal.aborted) this.failed();
      });
  }

  override abort() {
    this.lifetime.abort();
  }
}

export function openPdf(data: PdfData, fail: () => void) {
  // Worker 会接管缓冲区。分段模式只复制第一段，后续各段直接移交。
  return getDocument(
    'initial' in data
      ? {
          range: new PreviewTransport(data, fail),
          rangeChunkSize: PDF_CHUNK_SIZE,
          disableStream: true,
          disableAutoFetch: true,
        }
      : { data: new Uint8Array(data.slice(0)) },
  );
}
