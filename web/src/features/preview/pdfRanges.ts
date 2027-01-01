import { requestByteResponse } from '../../api/http';

export const PDF_CHUNK_SIZE = 1024 * 1024;

export interface PdfStart {
  readonly url: string;
  readonly initial: ArrayBuffer;
  readonly total: number;
  readonly etag: string;
}

export type PdfData = ArrayBuffer | PdfStart;

/** 已完成批次的页数。清单不包含 PDF 内容，阅读器按视口单独取每一批。 */
export interface PreparingPdf {
  readonly preparing: true;
  readonly batches: readonly { readonly url: string; readonly offset: number; readonly count: number }[];
  readonly pages: number;
}
export type PreviewData = PdfData | PreparingPdf;

const changed = () => new Error('预览文件已变化或读取不完整，请重新打开');

function bounds(response: Response, begin: number, end: number) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  if (!match || response.status !== 206) throw changed();
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(total) ||
    begin >= total ||
    Number(match[1]) !== begin ||
    Number(match[2]) !== Math.min(end, total) - 1
  )
    throw changed();
  return total;
}

/** 从第一段同时拿到文件长度和版本，避免先下载整份文件或另发一次 HEAD。 */
export async function startPdf(url: string, signal: AbortSignal): Promise<PreviewData> {
  const response = await requestByteResponse(url, signal, {
    Range: `bytes=0-${PDF_CHUNK_SIZE - 1}`,
  });
  if (response.status === 202) {
    const { version, pages } = await response.json();
    if (!Array.isArray(pages) || (pages.length && typeof version !== 'string')) throw changed();
    let offset = 0;
    const batches = pages.map((count, batch) => {
      if (!Number.isSafeInteger(count) || count < 1 || offset + count > 10000) throw changed();
      const params = new URLSearchParams({ version, batch: String(batch) });
      const part = { url: `${url}${url.includes('?') ? '&' : '?'}${params}`, offset, count };
      offset += count;
      return part;
    });
    return { preparing: true, batches, pages: offset };
  }
  // 兼容旧服务端和不能稳定分段的来源。
  if (response.status === 200) return response.arrayBuffer();
  const total = bounds(response, 0, PDF_CHUNK_SIZE);
  const initial = await response.arrayBuffer();
  if (initial.byteLength !== Math.min(PDF_CHUNK_SIZE, total)) throw changed();
  if (total === initial.byteLength) return initial;
  const etag = response.headers.get('etag');
  if (!etag || etag.startsWith('W/')) throw changed();
  return { url, initial, total, etag };
}

export async function pdfChunk(source: PdfStart, begin: number, end: number, signal: AbortSignal) {
  const response = await requestByteResponse(source.url, signal, {
    Range: `bytes=${begin}-${end - 1}`,
    'If-Match': source.etag,
  });
  if (response.headers.get('etag') !== source.etag || bounds(response, begin, end) !== source.total)
    throw changed();
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== end - begin) throw changed();
  return new Uint8Array(bytes);
}
