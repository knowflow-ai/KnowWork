import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { PdfPage } from './PdfPage';

const tasks = vi.hoisted(() => ({ cancel: vi.fn(), render: vi.fn() }));

vi.mock('./pdfRender', () => ({
  pdfTextRenderer: () => () => ({ cancel: tasks.cancel }),
  renderPdfPage: async (
    _pdf: unknown,
    page: number,
    _canvas: unknown,
    _signal: unknown,
    _ratio: number,
    text: () => unknown,
  ) => {
    text();
    tasks.render(page);
    return { width: 320, height: 180 };
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('可见页先画，快速划过的邻页不画，离屏清空画布和文字，滚回时重画', async () => {
  vi.useFakeTimers();
  const observers: ((on: boolean, target: Element) => void)[] = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        observers.push((on, target) =>
          callback(
            [{ isIntersecting: on, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      observe() {}
      unobserve() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const props = {
    pdf: {} as PDFDocumentProxy,
    requested: false,
    zoom: 1,
    signal: new AbortController().signal,
  };
  const { container } = render(
    <div className="kw-zoom-scrollport">
      <PdfPage {...props} page={1} />
      <PdfPage {...props} page={2} />
    </div>,
  );
  const pages = container.querySelectorAll('[data-pdf-page]');
  expect(observers).toHaveLength(2);
  await act(async () => {
    observers[1]!(true, pages[0]!);
    observers[0]!(true, pages[1]!);
  });
  const canvas = screen.getByRole('img', { name: '第 2 页' }) as HTMLCanvasElement;
  expect(tasks.render.mock.calls).toEqual([[2]]);
  await act(async () => {
    observers[1]!(false, pages[0]!);
    observers[0]!(false, pages[1]!);
    observers[1]!(false, pages[1]!);
    vi.advanceTimersByTime(300);
  });
  expect(canvas.width).toBe(0);
  expect(tasks.cancel).toHaveBeenCalledOnce();
  expect(container.querySelectorAll('canvas')).toHaveLength(0);
  expect(screen.getByLabelText('第 2 页加载中')).toHaveStyle({ aspectRatio: '1 / 0.5625' });
  await act(async () => observers[0]!(true, pages[1]!));
  expect(tasks.render.mock.calls).toEqual([[2], [2]]);
});
