/** 用户消息的文字：开头带的引用显示成一行引用（悬停看全文），其余照原样（照官方 dsh-message-quotes）。 */
import { QuotePreview } from '@deepseek-ai/dsh-client-ui-primitives/src/client/QuotePreview.tsx';
import { messageParts } from '../quotes';

export function UserText({ text }: { readonly text: string }) {
  return messageParts(text).map((part, index) =>
    'quote' in part ? (
      <div key={index} className="kw-user-quote">
        <QuotePreview text={part.quote} />
      </div>
    ) : (
      <div key={index}>{part.text}</div>
    ),
  );
}
