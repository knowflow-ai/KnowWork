import { afterEach, describe, expect, it, vi } from 'vitest';
import { setEmbedToken } from '../../api/embedAuth';
import { pdfChunk, PDF_CHUNK_SIZE, startPdf } from './pdfRanges';

const url = '/api/files/preview';
const etag = '"v1"';
const signal = new AbortController().signal;

function response(begin: number, size: number, total: number, tag = etag) {
  return new Response(new Uint8Array(size), {
    status: 206,
    headers: { ETag: tag, 'Content-Range': `bytes ${begin}-${begin + size - 1}/${total}` },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  setEmbedToken(null);
});

describe('分段加载 PDF', () => {
  it('200 MiB 文件只先取 1 MiB，跳到末尾带同一版本和嵌入会话凭据', async () => {
    const total = 200 * PDF_CHUNK_SIZE;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(0, PDF_CHUNK_SIZE, total))
      .mockResolvedValueOnce(response(total - 8, 8, total));
    vi.stubGlobal('fetch', fetch);
    setEmbedToken('emb_test');
    const source = await startPdf(url, signal);
    if (!('initial' in source)) throw new Error('预览不应读取整份文件');
    expect(source.initial.byteLength).toBe(PDF_CHUNK_SIZE);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1].headers.Range).toBe('bytes=0-1048575');
    expect(await pdfChunk(source, total - 8, total, signal)).toHaveLength(8);
    expect(fetch).toHaveBeenLastCalledWith(url, {
      headers: {
        Range: `bytes=${total - 8}-${total - 1}`,
        'If-Match': etag,
        Authorization: 'Bearer emb_test',
      },
      credentials: 'omit',
      signal,
    });
  });

  it('小文件和旧版服务端一次返回就能读，不重发', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(0, 10, 10))
      .mockResolvedValueOnce(new Response('abcd'));
    vi.stubGlobal('fetch', fetch);
    expect(await startPdf(url, signal)).toHaveProperty('byteLength', 10);
    expect(await startPdf(url, signal)).toHaveProperty('byteLength', 4);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('拒绝不同版本、错误区间、截断和中途退回的整文件', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const source = { url, initial: new ArrayBuffer(0), total: 100, etag };
    for (const result of [
      response(10, 3, 100, '"v2"'),
      response(11, 3, 100),
      new Response('x', { status: 206, headers: { ETag: etag, 'Content-Range': 'bytes 10-12/100' } }),
      new Response('full'),
      new Response(null, { status: 412 }),
    ]) {
      fetch.mockResolvedValueOnce(result);
      await expect(pdfChunk(source, 10, 13, signal)).rejects.toThrow();
    }
  });
});

it('分批清单按实际页数连续编号，轮询不下载批次正文', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ version: 'run-2', pages: [3, 2, 1] }, { status: 202 }))
    .mockResolvedValueOnce(response(0, PDF_CHUNK_SIZE, PDF_CHUNK_SIZE * 2));
  vi.stubGlobal('fetch', fetch);
  const request = url + '?progressive=true';
  const source = await startPdf(request, signal);
  expect(source).toEqual({
    preparing: true,
    pages: 6,
    batches: [0, 3, 5].map((offset, index) => ({
      url: request + '&version=run-2&batch=' + index,
      offset,
      count: 3 - index,
    })),
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await startPdf(request, signal)).toMatchObject({ url: request, total: PDF_CHUNK_SIZE * 2, etag });
});
