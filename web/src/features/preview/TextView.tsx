/**
 * 纯文本预览（Markdown 带定位时也按原文显示，才能标出引用的那段）：有字符区间按区间标，没有就按引用原文找
 * （原文里的空白可能被压成了一个空格，按「空白都算一处」匹配）；标出的那段滚到中间。
 */
import { useEffect, useRef } from 'react';
import type { TextLocate } from './locate';

function range(text: string, focus?: TextLocate): readonly [number, number] | undefined {
  if (!focus) return undefined;
  if (
    focus.start !== undefined &&
    focus.end !== undefined &&
    focus.start >= 0 &&
    focus.end > focus.start &&
    focus.end <= text.length
  ) {
    // 后端按 Unicode 码点计数，slice 按 UTF-16 码元计数。只扫描到选区末尾。
    let offset = 0;
    let start = 0;
    let index = 0;
    for (const char of text) {
      if (index === focus.start) start = offset;
      offset += char.length;
      if (++index === focus.end) return [start, offset];
    }
  }
  const words = focus.quote.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return undefined;
  const pattern = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'));
  const found = pattern.exec(text);
  return found ? [found.index, found.index + found[0].length] : undefined;
}

/**
 * @param wrap 长行自动换行（默认开，同官方预览）；关掉时整行不断，横着滚
 */
export function TextView({
  text,
  focus,
  wrap = true,
}: {
  readonly text: string;
  readonly focus?: TextLocate;
  readonly wrap?: boolean;
}) {
  const className = wrap ? 'kw-preview-text' : 'kw-preview-text is-nowrap';
  const mark = useRef<HTMLElement>(null);
  const hit = range(text, focus);
  const at = hit?.[0];
  useEffect(() => {
    if (at !== undefined) mark.current?.scrollIntoView?.({ block: 'center' });
  }, [at]);
  if (!hit) return <pre className={className}>{text}</pre>;
  return (
    <pre className={className}>
      {text.slice(0, hit[0])}
      <mark ref={mark} className="kw-preview-mark">
        {text.slice(hit[0], hit[1])}
      </mark>
      {text.slice(hit[1])}
    </pre>
  );
}
