/**
 * 引用追问：选中回答里的一段，带进下一条消息。照官方 dsh-message-quotes：引用就是消息开头普通的 Markdown 引用块，
 * 不另存字段，模型、历史、各端看到的是同一段文字；显示时再从文字里认出来（官方的识别函数）。
 */
import { formatQuoteText } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/quote-text.ts';
import { messageQuoteRanges, quoteTextOf } from '@deepseek-ai/dsh-message-quotes/src/client/quote-text.ts';
import { CITE_PREFIX } from './components/citations';

/** 回答渲染时把出处编号改写成了 [n](kw-cite:…)（citations.ts），引用里还原成编号 */
const CITED = new RegExp(`\\[(\\d{1,4})\\]\\(<?${CITE_PREFIX}[^)]*\\)`, 'g');
/** 知识库图片的地址带签名、会过期，引用里不留 */
const IMAGE = /!\[[^\]]*\]\([^)]*\)/g;

/** 选区还原出来的 Markdown → 引用里留的文字 */
export function quotable(markdown: string): string {
  return markdown
    .replace(IMAGE, '')
    .replace(CITED, '[$1]')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 引用拼在消息前面，每段之间、和正文之间空一行 */
export function withQuotes(quotes: readonly string[], text: string): string {
  return [...quotes.map(formatQuoteText), text].join('\n\n');
}

export type MessagePart = { readonly quote: string } | { readonly text: string };

/** 用户消息拆成引用与文字，按先后；没有引用就是一整段文字 */
export function messageParts(message: string): readonly MessagePart[] {
  const ranges = messageQuoteRanges(message);
  if (ranges.length === 0) return [{ text: message }];
  const bounds = [...ranges, { start: message.length, end: message.length }];
  return bounds.flatMap((range, index): readonly MessagePart[] => {
    const between = message.slice(bounds[index - 1]?.end ?? 0, range.start).replace(/^\n+|\n+$/g, '');
    return [
      ...(between.trim() ? [{ text: between }] : []),
      ...(range.end > range.start ? [{ quote: quoteTextOf(message.slice(range.start, range.end)) }] : []),
    ];
  });
}

/** 消息里用户自己打的字（去掉引用），给轮次预览用；只有引用时用引用的内容 */
export function typedText(message: string): string {
  const parts = messageParts(message);
  const typed = parts.flatMap((part) => ('text' in part ? [part.text] : []));
  return (typed.length > 0 ? typed : parts.flatMap((part) => ('quote' in part ? [part.quote] : []))).join(
    ' ',
  );
}
