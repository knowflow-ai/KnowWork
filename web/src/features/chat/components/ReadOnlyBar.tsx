/**
 * 只能看的对话，输入框换成一条说明栏（2026-12-12 设计稿）：在别的电脑上执行的本机对话，拿到网页或另一台电脑上看时，
 * 原来是一个灰掉的输入框（回答方式、+、@、模型都还摆着，像能用），原因写在占位提示里、长了被截断，下面还漂着「本机」。
 * 现在直说在哪台电脑上执行、这里只能看、回哪接着聊。没有「在桌面端打开」：桌面端的唤起链接只认连服务器
 * （knowwork://connect），打不开某一段对话，而且只在那台电脑上才有用。
 */
import type { ReactNode } from 'react';
import { Desktop } from '@openai/apps-sdk-ui/components/Icon';

export function ReadOnlyBar({
  reason,
  footnote,
}: {
  readonly reason: string;
  readonly footnote?: ReactNode;
}) {
  return (
    <div className="kw-readonly">
      <div className="kw-readonly-bar" role="status" aria-label="只能看">
        <span className="kw-readonly-icon" aria-hidden>
          <Desktop />
        </span>
        <span className="kw-readonly-text">
          <span className="kw-readonly-title">{reason}</span>
          <span className="kw-secondary">它用的是那台电脑上的文件，回到那台电脑上的桌面端接着聊。</span>
        </span>
      </div>
      {footnote ? <div className="kw-composer-hint">{footnote}</div> : null}
    </div>
  );
}
