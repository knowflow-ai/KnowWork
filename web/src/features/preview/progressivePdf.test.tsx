import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import PdfView from './PdfView';

const { open, paint, visible } = vi.hoisted(() => ({
  open: vi.fn(),
  paint: vi.fn(),
  visible: vi.fn<(node: Element) => boolean>(() => true),
}));
vi.mock('./pdfTransport', () => ({ openPdf: open }));
vi.mock('./pdfRender', () => ({
  PAGE_SCALE: 1,
  renderPdfPage: paint,
  pdfTextRenderer: () => () => undefined,
}));
vi.mock('./pdfVisibility', () => ({
  observePage: (node: Element, near: (value: boolean) => void) => near(visible(node)),
}));

it('真正逐批追加 3、6、9、10 页，未完成时能读第 4 页，保持已打开的 PDF、滚动和缩放', async () => {
  const getPage = async () => ({ getViewport: () => ({ width: 800, height: 450 }) });
  const first = { numPages: 3, getPage };
  const second = { numPages: 3, getPage };
  const full = { numPages: 10, getPage };
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    expect(init.headers).toMatchObject({ Range: 'bytes=0-1048575' });
    return new Response('batch', { status: 206, headers: { 'Content-Range': 'bytes 0-4/5' } });
  });
  vi.stubGlobal('fetch', fetch);
  const preview = (n: number) => (
    <PdfView
      data={{
        preparing: true,
        pages: Math.min(n * 3, 10),
        batches: [3, 3, 3, 1].slice(0, n).map((count, i) => ({ count, offset: i * 3, url: '/part/' + i })),
      }}
    />
  );
  let finish!: (value: typeof full) => void;
  const pending = new Promise<typeof full>((resolve) => {
    finish = resolve;
  });
  const releaseFirst = vi.fn();
  open
    .mockReturnValueOnce({ promise: Promise.resolve(first), destroy: releaseFirst })
    .mockReturnValueOnce({ promise: Promise.resolve(second), destroy: vi.fn() })
    .mockReturnValueOnce({ promise: Promise.resolve({ ...first }), destroy: vi.fn() })
    .mockReturnValueOnce({ promise: Promise.resolve({ numPages: 1, getPage }), destroy: vi.fn() })
    .mockReturnValueOnce({ promise: pending, destroy: vi.fn() });
  paint.mockResolvedValue({ width: 800, height: 450 });
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  try {
    const { container, rerender } = render(preview(1));
    await screen.findByText(/已生成 3 页/);
    const page = await screen.findByRole('img', { name: '第 2 页' });
    const port = container.querySelector('.kw-zoom-scrollport') as HTMLElement;
    const scale = screen.getByRole('button', { name: '缩放比例' });
    const initial = scale.textContent;
    fireEvent.wheel(port, { ctrlKey: true, deltaY: -40 });
    await waitFor(() => expect(scale.textContent).not.toBe(initial));
    const zoom = scale.textContent;
    port.scrollTop = 550;
    for (const [n, pages] of [
      [2, 6],
      [3, 9],
      [4, 10],
    ] as const) {
      rerender(preview(n));
      await screen.findByRole('img', { name: `第 ${pages} 页` });
      expect(screen.getByRole('img', { name: '第 2 页' })).toBe(page);
      expect(port.scrollTop).toBe(550);
      expect(fetch).toHaveBeenCalledTimes(n);
      expect(open).toHaveBeenCalledTimes(n);
      expect(screen.getByRole('status')).toHaveTextContent(`已生成 ${pages} 页`);
      expect(paint.mock.calls.some(([pdf, number]) => pdf === second && number === 1)).toBe(true);
    }
    rerender(<PdfView data={new ArrayBuffer(2)} />);
    expect(page).toBeInTheDocument();
    expect(releaseFirst).not.toHaveBeenCalled();
    finish(full);
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    await screen.findByRole('img', { name: '第 10 页' });

    expect(container.querySelector('.kw-zoom-scrollport')).toBe(port);
    expect(releaseFirst).toHaveBeenCalledTimes(1);
    expect(port.scrollTop).toBe(550);
    expect(screen.getByRole('button', { name: '缩放比例' })).toHaveTextContent(zoom!);
    expect(paint.mock.calls.some(([pdf, number]) => pdf === full && number === 2)).toBe(true);
  } finally {
    context.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('选中尚未生成的第 5 页，批次到达时只查批内第 2 页，合并后仍定位到第 5 页', async () => {
  const textPages: number[] = [];
  const fake = (numPages: number) => ({
    numPages,
    getPage: async (page: number) => ({
      getViewport: () => ({
        width: 800,
        height: 450,
        convertToViewportPoint: (x: number, y: number) => [x, 450 - y],
      }),
      getTextContent: async () => {
        textPages.push(page);
        return { items: [{ str: '行业发展环境', width: 60, height: 10, transform: [1, 0, 0, 10, 20, 300] }] };
      },
      cleanup: vi.fn(),
    }),
  });
  const focus = {
    type: 'pdf' as const,
    slide: true as const,
    page: 5,
    quotes: ['行业发展环境', '无关的说明'],
    boxes: [],
  };
  const first = { offset: 0, count: 3, url: '/part/0' };
  const second = { offset: 3, count: 3, url: '/part/1' };
  const complete = new ArrayBuffer(10);
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('batch', { status: 206, headers: { 'Content-Range': 'bytes 0-4/5' } })),
  );
  // 第二批在视口之外，单靠可见性观察器不会加载。
  visible.mockImplementation(
    (node) => !node.classList.contains('kw-pdf-batch') || node.previousElementSibling === null,
  );
  open.mockReset();
  for (const n of [3, 3, 6])
    open.mockReturnValueOnce({ promise: Promise.resolve(fake(n)), destroy: vi.fn() });
  paint.mockResolvedValue({ width: 800, height: 450 });
  try {
    const { container, rerender } = render(
      <PdfView focus={focus} data={{ preparing: true, pages: 3, batches: [first] }} />,
    );
    await screen.findByRole('img', { name: '第 1 页' });
    expect(textPages).toEqual([]);
    rerender(<PdfView focus={focus} data={{ preparing: true, pages: 6, batches: [first, second] }} />);
    const markedPage = () =>
      container
        .querySelector('[data-pdf-mark]')
        ?.parentElement?.querySelector('canvas')
        ?.getAttribute('aria-label');
    await waitFor(() => expect(markedPage()).toBe('第 5 页'));
    expect(textPages).toEqual([2]);
    rerender(<PdfView focus={focus} data={complete} />);
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    await waitFor(() => expect(markedPage()).toBe('第 5 页'));
    expect(textPages).toEqual([2, 5]);
    rerender(<PdfView focus={{ ...focus, page: 3, quotes: ['找不到的原文'] }} data={complete} />);
    await waitFor(() => expect(textPages).toEqual([2, 5, 3]));
    expect(markedPage()).toBeUndefined();
  } finally {
    visible.mockReturnValue(true);
    context.mockRestore();
    vi.unstubAllGlobals();
  }
});
