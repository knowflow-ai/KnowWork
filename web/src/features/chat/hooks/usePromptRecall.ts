/**
 * 输入框里按 ↑ 找回这段对话里发过的话，再按往前翻，↓ 往回翻，翻过最新一条回到空输入框。规则照官方
 * dsh-client-ui-conversation 的 recallHistory：从空输入框开始，光标在末尾、找回来的话没改过才接着翻。
 */
import { useRef, type KeyboardEvent } from 'react';

interface Field {
  readonly value: string;
  readonly put: (text: string) => void;
}

/** prompts 按先后（最早的在前），连着重复的已经并成一条 */
export function usePromptRecall(prompts: readonly string[], { value, put }: Field) {
  // 记第几条而不是倒数第几条：翻的时候又来了新的，位置不会错
  const shown = useRef<{ readonly index: number; readonly text: string } | null>(null);
  /** 返回 true 表示这一下用掉了 */
  return (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return false;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    const { selectionStart, selectionEnd } = event.currentTarget;
    if (event.nativeEvent.isComposing || selectionStart !== value.length || selectionEnd !== value.length) {
      return false;
    }
    const browsing = shown.current?.text === value && value !== '' ? shown.current.index : null;
    if (browsing === null && value !== '') return false;
    const next = (browsing ?? prompts.length) + (event.key === 'ArrowUp' ? -1 : 1);
    if (next < 0 || next > prompts.length) return false;
    const text = prompts[next] ?? '';
    shown.current = text ? { index: next, text } : null;
    put(text);
    return true;
  };
}
