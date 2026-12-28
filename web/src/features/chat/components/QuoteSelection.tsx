/**
 * 选中回答里的一段文字，旁边浮出「引用文本」，点了带进输入框接着问（照 ChatGPT）。选区认定、还原成 Markdown、跟着滚动
 * 摆位置都是官方的 useTextInteraction（dsh-client-ui-chat 0.4.0-rc.1），按钮的行为照官方 dsh-message-quotes。
 * 包在消息列外面：里面标了 data-text-interaction-source 的才选得出来（Markdown.tsx，写完的回答正文）。
 */
import { useCallback, useRef, type ReactNode } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { useTextInteraction } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/text-interaction.ts';
import { MarkdownDelegateProvider } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/MarkdownDelegate.tsx';
import { zh } from '@deepseek-ai/dsh-message-quotes/src/client/locales.ts';
import { quotable } from '../quotes';

const OWNERS = ['quote'] as const;

interface Props {
  /** 引用这段文字；不给就不浮出来（这里不能继续这段对话） */
  readonly onQuote?: (text: string) => void;
  readonly children: ReactNode;
}

export function QuoteSelection({ onQuote, children }: Props) {
  const column = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const enabled = onQuote !== undefined;
  const admit = useCallback(
    (gesture: { readonly trigger: string; readonly readText: () => string | null }) =>
      enabled && gesture.trigger === 'selection' && quotable(gesture.readText() ?? '') ? OWNERS[0] : null,
    [enabled],
  );
  const { active, readText, clearSelection, dismiss, selectionRef } = useTextInteraction(
    column,
    surface,
    admit,
    OWNERS,
  );
  const quote = () => {
    const text = quotable(readText() ?? '');
    if (text) {
      onQuote?.(text);
      clearSelection();
    }
    dismiss();
  };
  return (
    <div className="kw-chat-column" ref={column}>
      <MarkdownDelegateProvider selectionRef={selectionRef}>{children}</MarkdownDelegateProvider>
      <div ref={surface} className="kw-quote-surface" aria-hidden={active === null}>
        {active ? (
          // 按下时不让焦点挪走，不然选区没了
          <Button
            color="secondary"
            variant="outline"
            size="sm"
            onPointerDown={(event) => event.preventDefault()}
            onClick={quote}
          >
            {zh['quote.add']}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
