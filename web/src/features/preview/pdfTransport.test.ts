import { afterEach, expect, it, vi } from 'vitest';
import { openPdf } from './pdfTransport';
import { PDF_CHUNK_SIZE, startPdf } from './pdfRanges';

// 在 Node 里让 PDF.js 用随包 Worker。只替换构建时生成的 Worker URL。
vi.mock('./pdfjs', async () => {
  const lib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  lib.GlobalWorkerOptions.workerSrc = './pdf.worker.mjs';
  return lib;
});

afterEach(() => vi.unstubAllGlobals());

it('200 MiB 合成文件：PDF.js 画首页只需首尾两段时不会下载中间的大对象', async () => {
  const size = 200 * PDF_CHUNK_SIZE;
  let head = '%PDF-1.7\n';
  const offsets: number[] = [];
  for (const object of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << >> /Contents 4 0 R >>',
    '<< /Length 4 >>\nstream\nq Q\nendstream',
  ]) {
    offsets.push(head.length);
    head += `${offsets.length} 0 obj\n${object}\nendobj\n`;
  }
  offsets.push(head.length);
  const xref =
    'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n';
  const offset = size - xref.length - 16;
  const end = '\nendstream\nendobj\n';
  const stream = '5 0 obj\n<< /Length 000000000 >>\nstream\n';
  head += stream.replace(
    '000000000',
    String(offset - end.length - head.length - stream.length).padStart(9, '0'),
  );
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode(head));
  bytes.set(new TextEncoder().encode(end + xref + offset + '\n%%EOF\n'), offset - end.length);
  let transferred = 0;
  vi.stubGlobal('fetch', async (_url: string, { headers }: { headers: Record<string, string> }) => {
    const [begin = 0, last = 0] = headers.Range!.slice(6).split('-').map(Number);
    transferred += last + 1 - begin;
    return new Response(bytes.slice(begin, last + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${begin}-${last}/${size}`, ETag: '"v1"' },
    });
  });
  const source = await startPdf('/document', new AbortController().signal);
  if ('preparing' in source) throw new Error('完整 PDF 应当可读');
  const fail = vi.fn();
  const task = openPdf(source, fail);
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    await page.getOperatorList();
    expect(fail).not.toHaveBeenCalled();
    expect(transferred).toBe(2 * PDF_CHUNK_SIZE);
  } finally {
    await task.destroy();
  }
});
