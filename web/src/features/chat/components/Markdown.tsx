/**
 * 回答正文渲染：直接用官方 MarkdownText（@deepseek-ai/dsh-client-ui-primitives 0.4.0-rc.1 的 markdown/：增量流式解析、
 * 中文加粗、代码高亮、公式、表格、文件链接、图片，排版都是官方的）。
 * 我们的协议经官方留的口子接进去，不改官方组件：
 * - 引用 [n]、知识库图片 [IMG:n:j]：先改写成官方认的链接与图片（citations.ts）；引用链接的点击在外层接住，弹我们的
 *   出处气泡（Citation.tsx）；图片直接写成绝对地址（回答还在输出时就显示），点了在看图层里放大；
 * - 文件链接（官方判定）交给对话的来源在右侧打开；没有打开方式（云端对话、别的电脑上看本机会话）时官方只显示文字；
 * - 行内代码点到这一轮改过、交付的文件（turnFiles.ts）变成官方的文件提及；
 * - 代码块经官方代码块委托：mermaid 画成图（正在输出时先显示代码），math 是官方公式块，其余是官方代码块。
 * 不渲染原始 HTML（官方本来就当文字）。
 */
import { useCallback, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx';
import {
  MarkdownDelegateProvider,
  type MarkdownDelegateFenceInfo,
} from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/MarkdownDelegate.tsx';
import {
  FenceCodeBlock,
  FenceMathBlock,
} from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/FenceBlocks.tsx';
import { translator } from '../../../official/locale';
import { ImageViewer } from '../../../ui/ImageViewer';
import { publicOrigin } from '../../../utils/publicOrigin';
import { Citation, type CitationAnchor, type CitationSource } from './Citation';
import { CITE_PREFIX, citationOf, markCitations } from './citations';
import { FileLinkContext, useFileOpener, type FileOpener } from './fileLinkContext';
import { MermaidDiagram } from './MermaidDiagram';
import { turnFileOf } from './turnFiles';

type Sources = Readonly<Record<number, CitationSource>>;

interface Props {
  readonly text: string;
  /** 本会话引用目录；undefined 表示还没拉到，此时编号照常显示、图先不显示。 */
  readonly sources?: Sources;
  /** 回答还在逐字输出（官方增量解析；末尾那块代码可能还没写完，mermaid 先不画图） */
  readonly streaming?: boolean;
  /** 这一轮改过、交付的文件（turnFiles.ts）：正文里反引号点到它们的变成文件链接 */
  readonly files?: readonly string[];
}

/** 给里面的回答正文、交付卡片接上这段对话里文件的打开方式；不给就是打不开（文件链接只显示文字）。 */
export function FileLinks({
  opener,
  children,
}: {
  readonly opener?: FileOpener;
  readonly children?: ReactNode;
}) {
  return <FileLinkContext.Provider value={opener}>{children}</FileLinkContext.Provider>;
}

// 官方组件的文案（复制、代码块、脚注）都在官方公共词典里
const t = translator({});
const LABELS = {
  code: {
    copyLabel: t('copy'),
    copiedLabel: t('copied'),
    toolbarLabels: {
      codeLabel: t('codeBlock.title'),
      wrapLabel: t('codeBlock.wrap'),
      unwrapLabel: t('codeBlock.unwrap'),
    },
  },
  footnotes: t('markdown.footnotes'),
};

/** 官方代码块委托：mermaid 画图（还在输出时先显示代码），math 公式块，其余官方代码块 */
function renderCode(fence: MarkdownDelegateFenceInfo): ReactNode {
  if (fence.lang === 'mermaid' && !fence.streaming) return <MermaidDiagram source={fence.code} />;
  if (fence.lang === 'math' && !fence.streaming) return <FenceMathBlock code={fence.code} />;
  return (
    <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={LABELS.code} />
  );
}

/**
 * 站内取图地址补成绝对的 http(s) 地址（官方只直接显示 http(s) 的图）：浏览器里是页面自己的地址；桌面端页面是
 * knowwork-app://，补成它连着的服务地址（publicOrigin）。取图地址带签名，不靠登录凭据，直接取得到
 */
const absolute = (url: string) => new URL(url, publicOrigin()).href;

const NO_FILES: readonly string[] = [];

interface OpenCitation {
  readonly index: number;
  readonly claim?: string;
  readonly at: CitationAnchor;
}

/** 中键点引用上标：不让浏览器（桌面端是系统）去开 kw-cite: 这种地址 */
function stayOnCitation(event: MouseEvent<HTMLDivElement>): void {
  if ((event.target as Element).closest(`a[href^="${CITE_PREFIX}"]`) !== null) event.preventDefault();
}

export function Markdown({ text, sources, streaming = false, files = NO_FILES }: Props) {
  const opener = useFileOpener();
  const root = useRef<HTMLDivElement>(null);
  const [cited, setCited] = useState<OpenCitation | null>(null);
  const [zoomed, setZoomed] = useState<{ readonly url: string; readonly caption?: string } | null>(null);
  const marked = useMemo(() => markCitations(text, sources, absolute), [text, sources]);
  const fileMentions = useMemo(
    () =>
      opener === undefined || files.length === 0
        ? undefined
        : {
            resolve: (value: string) => {
              const path = turnFileOf(value, files);
              return path === undefined
                ? undefined
                : { open: () => opener.open({ path }), label: `打开 ${path}`, title: path };
            },
          },
    [opener, files],
  );
  const openFile = useMemo(
    () =>
      opener === undefined
        ? undefined
        : (path: string, options?: { readonly line?: number }) =>
            opener.open({ path, ...(options?.line === undefined ? {} : { line: options.line }) }),
    [opener],
  );
  // 引用上标（官方画成 kw-cite: 链接）点了弹出处气泡；知识库图片点了放大。在捕获阶段接住，浏览器不去跳那个链接
  const onClickCapture = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const target = event.target as Element;
      const anchor = target.closest(`a[href^="${CITE_PREFIX}"]`);
      const box = root.current;
      if (anchor !== null && box !== null) {
        event.preventDefault();
        event.stopPropagation();
        const citation = citationOf(anchor.getAttribute('href') ?? '');
        if (citation === undefined) return;
        const r = anchor.getBoundingClientRect();
        const base = box.getBoundingClientRect();
        setCited({
          ...citation,
          at: { top: r.top - base.top, left: r.left - base.left, width: r.width, height: r.height },
        });
        return;
      }
      const image = target.closest('img');
      if (image === null || sources === undefined) return;
      const src = image.getAttribute('src') ?? '';
      const known = Object.values(sources)
        .flatMap((source) => source.images ?? [])
        .find((item) => src.startsWith(absolute(item.url)));
      if (known !== undefined) setZoomed(known);
    },
    [sources],
  );
  return (
    <div
      className="kw-markdown"
      ref={root}
      onClickCapture={onClickCapture}
      onAuxClickCapture={stayOnCitation}
    >
      <MarkdownDelegateProvider openFile={openFile} renderCode={renderCode}>
        {/* 写完的正文能选中引用（QuoteSelection）；还在写的文字会变，不给选 */}
        <MarkdownText
          text={marked}
          streaming={streaming}
          labels={LABELS}
          fileMentions={fileMentions}
          textInteractionSource={!streaming}
        />
      </MarkdownDelegateProvider>
      {cited ? (
        <Citation
          key={`${cited.index}:${cited.at.top}:${cited.at.left}`}
          index={cited.index}
          source={sources?.[cited.index]}
          claim={cited.claim}
          at={cited.at}
          onClose={() => setCited(null)}
        />
      ) : null}
      {zoomed ? (
        <ImageViewer
          src={zoomed.url}
          alt={zoomed.caption || '回答里的图'}
          caption={zoomed.caption}
          onClose={() => setZoomed(null)}
        />
      ) : null}
    </div>
  );
}
