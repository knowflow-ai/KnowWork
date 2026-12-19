import type { CitationSource } from '../events/types';
import { claimBefore } from './claim';

/** 官方 Markdown 只把绝对地址画成链接：引用用一个自己的协议名，点击在我们这边接住 */
export const CITE_PREFIX = 'kw-cite:';

// 后端要求模型写 [n]；兼容 [ID:n]、[^n]。后面紧跟「(」是 Markdown 链接、紧跟「:」是脚注定义，都不算引用。
const MARK = /\[(?:ID:|\^)?(\d{1,4})\](?![(:])/g;

// 回答里的图（服务端 knowledge/citations.py 的 IMAGE_MARK）：模型在它说明的那句话后面写 [IMG:n:j]
const IMAGE = /\[IMG:(\d{1,4}):(\d{1,3})\]/g;
// 模型偶尔把检索结果里的整段图片标记照抄进回答，归一成编号
const ECHOED = /<image\s+id=["']IMG:(\d{1,4}):(\d{1,3})["']\s*>[\s\S]*?<\/image>/gi;
// 流式输出到一半的编号先不显示，免得闪一下「[IMG:3」
const PARTIAL = /\[I(?:M(?:G(?::[\d:]*)?)?)?$/;

/** 链接地址里放得下任意文字：encodeURIComponent 不转的括号等也转掉，免得 Markdown 链接的地址提前结束 */
const inUrl = (text: string) =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** 图片说明放进 ![说明](...) 里：去掉会让方括号提前结束、换行的字符 */
const altOf = (text: string) => text.replace(/[[\]\\\n]/g, ' ').trim() || '图';

/**
 * 把引用与图片标记改写成官方 Markdown 认的写法（Markdown.tsx 再接住引用的点击）：
 * - 引用 [n] → [n](kw-cite:n?claim=…)：编号前面那句话放在地址里（官方渲染不保留链接标题），点开引用时按它把高亮收窄；
 *   引用目录拉到了、里面却没有这个编号的去掉（不存在的编号不显示，回答下方另有说明）；
 * - 图片 [IMG:n:j] → ![说明](<图片的绝对地址>)：官方渲染器直接显示绝对 http(s) 地址的图，回答还在输出时也一样
 *   （它的流式渲染不带「按路径显示图片」的口子，所以不能用自造的地址再换）；引用目录里找不到这张图时先不显示。
 * imageUrl 把站内取图地址补成绝对地址（页面里传当前站点，测试里原样）。
 */
export function markCitations(
  text: string,
  sources?: Readonly<Record<number, CitationSource>>,
  imageUrl: (url: string) => string = (url) => url,
): string {
  return text
    .replace(ECHOED, (_, n: string, j: string) => `[IMG:${n}:${j}]`)
    .replace(PARTIAL, '')
    .replace(IMAGE, (_, n: string, j: string) => {
      const image = sources?.[Number(n)]?.images?.[Number(j)];
      return image
        ? `![${altOf(image.caption || `出处 ${n} 里的图`)}](<${imageUrl(image.url).replace(/[<>\n]/g, encodeURIComponent)}>)`
        : '';
    })
    .replace(MARK, (_, n: string, offset: number, whole: string) => {
      if (sources && !sources[Number(n)]) return '';
      const claim = claimBefore(whole, offset);
      return claim ? `[${n}](${CITE_PREFIX}${n}?claim=${inUrl(claim)})` : `[${n}](${CITE_PREFIX}${n})`;
    });
}

/** 引用链接地址 → 编号与那句话；不是引用链接是 undefined */
export function citationOf(href: string): { readonly index: number; readonly claim?: string } | undefined {
  if (!href.startsWith(CITE_PREFIX)) return undefined;
  const [number, query = ''] = href.slice(CITE_PREFIX.length).split('?');
  const index = Number(number);
  if (!Number.isInteger(index)) return undefined;
  const claim = new URLSearchParams(query).get('claim');
  return claim ? { index, claim } : { index };
}

/** 复制回答用：去掉图片编号和照抄的图片标记（复制出去换不成图），图占的空行一起收掉。 */
export function withoutImages(text: string): string {
  return text
    .replace(ECHOED, '')
    .replace(IMAGE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 回答里引用到的编号，去重并保持首次出现的顺序。 */
export function citedNumbers(text: string): readonly number[] {
  return [...new Set([...text.matchAll(MARK)].map((match) => Number(match[1])))];
}

/** 回答引用到的一份文件：同一份文档的几处引用合成一项，文件按回答里首次引用的先后排。 */
export interface CitedFile {
  readonly key: string;
  readonly title: string;
  /** 引用这份文件的编号，从小到大 */
  readonly numbers: readonly number[];
  /** 引用到的页码，从小到大、去重 */
  readonly pages: readonly number[];
  /** 回答里首次引用的那处出处：点开文件时按它定位 */
  readonly first: CitationSource;
}

function fileKey(source: CitationSource): string {
  if (source.sourceId && source.docRef) return `doc:${source.sourceId}:${source.docRef}`;
  return source.url ? `url:${source.url}` : `title:${source.title}`;
}

const ascending = (values: readonly number[]) => [...new Set(values)].sort((a, b) => a - b);

/** 回答里引用到、引用目录里也有的编号，按文件归并。 */
export function citedFiles(
  text: string,
  sources: Readonly<Record<number, CitationSource>>,
): readonly CitedFile[] {
  const files = new Map<string, CitedFile>();
  for (const n of citedNumbers(text)) {
    const source = sources[n];
    if (!source) continue;
    const key = fileKey(source);
    const known = files.get(key) ?? { key, title: source.title, numbers: [], pages: [], first: source };
    files.set(key, {
      ...known,
      numbers: ascending([...known.numbers, n]),
      pages: source.page === undefined ? known.pages : ascending([...known.pages, source.page]),
    });
  }
  return [...files.values()];
}
