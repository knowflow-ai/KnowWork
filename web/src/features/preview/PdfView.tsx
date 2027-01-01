/**
 * PDF 阅读器（PPT、旧格式 Office 产物也先转成 PDF 再用它看），照 DSH 官方预览的 PDF 正文（client/pdf/pdf.js，MIT）：
 * 页面按需画（PdfPage）、可缩放（ZoomViewport）、文字能选中复制（pdfPage.ts 的文字层）。
 * 知识库的引用点开时带定位：滚到那一页并画出框（没有框时按原文找，见 pdfQuote.ts）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Skeleton } from '../../ui/Skeleton';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { PdfLocate } from './locate';
import { findOnPage, findQuotes, marksOn, type QuoteHit } from './pdfQuote';
import { openPdf } from './pdfTransport';
import { startPdf, type PdfData, type PreparingPdf, type PreviewData } from './pdfRanges';
import { observePage } from './pdfVisibility';
import { ApiError } from '../../api/http';
import { PdfPage } from './PdfPage';
import { PAGE_SCALE } from './pdfRender';
import { ZoomViewport } from './ZoomViewport';
import { FIT_WIDTH, type ZoomPreference } from './zoom';

/** 页面四周留白（CSS 里 .kw-pdf-body 的 padding），适应宽度时左右扣掉。 */
const PAGE_GUTTER = 12;

type Load =
  | {
      readonly kind: 'loaded';
      readonly data: PdfData;
      readonly pdf: PDFDocumentProxy;
      readonly signal: AbortSignal;
      /** 第一页的高宽比：没画的页按它占位（量不出来时为空，用样式表的默认值） */
      readonly ratio?: number;
    }
  | { readonly kind: 'failed'; readonly data: PdfData };

/** 第一页的高宽比；取不到时为空（占位用样式表的默认值，不因此打不开文档）。 */
async function firstPageSize(pdf: PDFDocumentProxy) {
  try {
    const viewport = (await pdf.getPage(1)).getViewport({ scale: 1 });
    return viewport.width > 0
      ? { ratio: viewport.height / viewport.width, width: viewport.width * PAGE_SCALE }
      : undefined;
  } catch {
    return undefined;
  }
}

/** 要高亮的页与框：定位带框就用框；没有框时按每处原文在文字里找（找到之前先停在定位给的页）。 */
function useTarget(
  pdf: PDFDocumentProxy | undefined,
  focus?: PdfLocate,
  offset?: number,
): QuoteHit | undefined {
  const [found, setFound] = useState<{
    readonly pdf: PDFDocumentProxy;
    readonly focus: PdfLocate;
    readonly hit: QuoteHit | undefined;
  }>();
  const boxed = focus && focus.boxes.length > 0;
  useEffect(() => {
    if (!pdf || !focus || boxed || focus.quotes.length === 0) return undefined;
    const search = new AbortController();
    const lookup =
      focus.page && (focus.slide || offset !== undefined)
        ? findOnPage(pdf, focus.quotes, focus.page, search.signal, offset)
        : findQuotes(pdf, focus.quotes, focus.page, search.signal);
    lookup.then(
      (hit) => !search.signal.aborted && setFound({ pdf, focus, hit }),
      () => !search.signal.aborted && setFound({ pdf, focus, hit: undefined }),
    );
    return () => search.abort();
  }, [pdf, focus, boxed, offset]);
  if (!focus) return undefined;
  if (boxed) return { page: focus.boxes[0]!.page, boxes: focus.boxes };
  const hit = found?.focus === focus && found.pdf === pdf ? found.hit : undefined;
  return hit ?? (focus.page ? { page: focus.page, boxes: [] } : undefined);
}

/** 一批一个独立 PDF。追加后面的批次不会重新打开或重绘前面的页。 */
function PdfBatch({
  batch,
  focus,
  zoom,
  ratio,
  width,
  onSize,
}: {
  readonly batch: PreparingPdf['batches'][number];
  readonly focus?: PdfLocate;
  readonly zoom: number;
  readonly ratio?: number;
  readonly width?: number;
  readonly onSize: (size: { width: number; ratio: number }) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(batch.offset === 0);
  const selected = focus?.boxes[0]?.page ?? focus?.page;
  const active = !!selected && selected > batch.offset && selected <= batch.offset + batch.count;
  const needed = near || active;
  const [loaded, setLoaded] = useState<{ pdf: PDFDocumentProxy; signal: AbortSignal }>();
  const target = useTarget(loaded?.pdf, active || focus?.boxes.length ? focus : undefined, batch.offset);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (host.current) return observePage(host.current, setNear);
  }, []);
  useEffect(() => {
    if (!needed) return;
    const controller = new AbortController();
    const { signal } = controller;
    let task: ReturnType<typeof openPdf> | undefined;
    async function read() {
      const source = await startPdf(batch.url, signal);
      if ('preparing' in source) throw new Error();
      signal.throwIfAborted();
      task = openPdf(source, () => {
        if (!signal.aborted) setFailed(true);
      });
      const pdf = await task.promise;
      if (pdf.numPages !== batch.count) throw new Error();
      const size = batch.offset === 0 ? await firstPageSize(pdf) : undefined;
      if (signal.aborted) return;
      if (size) onSize(size);
      setLoaded({ pdf, signal });
    }
    void read().catch((error) => {
      // 完整版刚替换了临时文件，下一次清单刷新会接上它。
      if (error instanceof ApiError && error.status === 409) return;
      if (!signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      void task?.destroy();
      setLoaded(undefined);
    };
  }, [needed, batch.url, batch.count, batch.offset, onSize, attempt]);

  return (
    <div
      ref={host}
      className={width ? 'kw-pdf-batch kw-zoom-surface' : 'kw-pdf-batch'}
      style={{ '--document-zoom-width': width ? `${width}px` : undefined } as React.CSSProperties}
    >
      {failed ? (
        <div className="kw-pdf-status" role="alert">
          <span>第 {batch.offset + 1} 页起的预览暂时不可用</span>
          <Button
            color="secondary"
            variant="outline"
            size="sm"
            onClick={() => {
              setFailed(false);
              setAttempt((value) => value + 1);
            }}
          >
            重试
          </Button>
        </div>
      ) : (
        Array.from({ length: batch.count }, (_, index) => {
          const page = batch.offset + index + 1;
          return loaded && needed ? (
            <PdfPage
              key={page}
              page={page}
              sourcePage={index + 1}
              pdf={loaded.pdf}
              signal={loaded.signal}
              requested={page === (target?.page ?? 1)}
              focused={page === target?.page}
              marks={marksOn(target, page)}
              zoom={zoom}
              ratio={ratio}
            />
          ) : (
            <div
              key={page}
              className="kw-pdf-placeholder"
              aria-label={`第 ${page} 页加载中`}
              style={{ aspectRatio: ratio ? `1 / ${ratio}` : undefined }}
            />
          );
        })
      )}
    </div>
  );
}

export default function PdfView({
  data,
  focus,
  reload,
}: {
  readonly data: PreviewData;
  readonly focus?: PdfLocate;
  readonly reload?: () => void;
}) {
  const [load, setLoad] = useState<Load>();
  const [attempt, setAttempt] = useState(0);
  const [pageWidth, setPageWidth] = useState<number>();
  const [renderZoom, setRenderZoom] = useState(1);
  const [preference, setPreference] = useState<ZoomPreference>(FIT_WIDTH);
  const onPreference = useCallback((next: ZoomPreference) => setPreference(next), []);
  const target = useTarget(load?.kind === 'loaded' && load.data === data ? load.pdf : undefined, focus);

  // 最后一次清单保留到正式 PDF 可以显示为止，切换时不卸载缩放和滚动容器。
  const [last, setLast] = useState<PreparingPdf>();
  if ('preparing' in data && data !== last) setLast(data);
  const [pageRatio, setPageRatio] = useState<number>();
  const onSize = useCallback((size: { width: number; ratio: number }) => {
    setPageWidth(size.width);
    setPageRatio(size.ratio);
  }, []);

  useEffect(() => {
    if ('preparing' in data) return;
    const lifetime = new AbortController();
    const dispose = () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      void task.destroy();
    };
    const fail = () => {
      if (lifetime.signal.aborted) return;
      setLoad({ kind: 'failed', data });
      setLast(undefined);
      dispose();
    };
    const task = openPdf(data, fail);
    task.promise.then(async (pdf) => {
      const size = await firstPageSize(pdf);
      if (lifetime.signal.aborted) return;
      setPageWidth(size?.width);
      setLoad({ kind: 'loaded', data, pdf, signal: lifetime.signal, ratio: size?.ratio });
      setLast(undefined);
    }, fail);
    return dispose;
  }, [data, attempt]);

  const current = load?.data === data ? load : undefined;
  if (!current && !last) {
    return (
      <div className="kw-pdf-state">
        <Skeleton rows={8} />
      </div>
    );
  }
  if (current?.kind === 'failed') {
    return (
      <div className="kw-pdf-state">
        <div className="kw-pdf-status" role="alert">
          <span>这个 PDF 打不开，请下载后查看</span>
          <Button
            color="secondary"
            variant="outline"
            size="sm"
            onClick={() => {
              if ('initial' in data && reload) reload();
              else setAttempt((value) => value + 1);
            }}
          >
            重试
          </Button>
        </div>
      </div>
    );
  }
  return (
    <ZoomViewport
      preference={preference}
      pageWidth={pageWidth}
      inset={PAGE_GUTTER * 2}
      onPreference={onPreference}
      onRenderZoom={setRenderZoom}
    >
      <section className="kw-pdf-body" data-pdf-preview>
        {last ? (
          <>
            {last.batches.map((batch) => (
              <PdfBatch
                key={batch.url}
                batch={batch}
                focus={focus}
                zoom={renderZoom}
                width={pageWidth}
                ratio={pageRatio}
                onSize={onSize}
              />
            ))}
            <p role="status" className="kw-pdf-status">
              已生成 {last.pages} 页，后续页面会自动显示
            </p>
          </>
        ) : (
          current &&
          Array.from({ length: current.pdf.numPages }, (_, index) => (
            <PdfPage
              key={index}
              pdf={current.pdf}
              page={index + 1}
              requested={index + 1 === (target?.page ?? 1)}
              signal={current.signal}
              zoom={renderZoom}
              onWidth={index === 0 ? setPageWidth : undefined}
              focused={target?.page === index + 1}
              marks={marksOn(target, index + 1)}
              ratio={current.ratio}
            />
          ))
        )}
      </section>
    </ZoomViewport>
  );
}
