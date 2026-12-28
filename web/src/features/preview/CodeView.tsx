/**
 * 代码文件的查看器：直接用官方的（@deepseek-ai/dsh-client-ui-code-viewer 0.4.0-rc.1 的 LazyCodeViewer：行号、语法高亮、文件内
 * 查找、复制，大文件只画看得见的行；编辑器和各语言的语法打开代码文件时才下载，不进首屏）。
 * 官方入口（src/client/index.ts 的 apply）里接的两样在这里接上：
 * - 键盘：焦点在代码里时，方向键、⌘F 查找、⌘A 全选这些键按官方的对照表（keys.ts）交给编辑器；Windows、Linux 上 ⌘ 换成 Ctrl；
 * - 配色：我们只有浅色。
 * 编辑器下载失败时退回纯文本（同官方 CodeBody）。
 */
import { useCallback, useState } from 'react';
import { LazyCodeViewer as CodeViewer } from '@deepseek-ai/dsh-client-ui-code-viewer/src/client/LazyCodeViewer.tsx';
import { codeKeyAction, type CodeKeyAction } from '@deepseek-ai/dsh-client-ui-code-viewer/src/client/keys.ts';
import { zh } from '@deepseek-ai/dsh-client-ui-code-viewer/src/client/locales.ts';
import { translator } from '../../official/locale';
import { valueHook } from '../../official/store';
import { TextView } from './TextView';

type ViewerProps = Parameters<typeof CodeViewer>[0];

const IS_MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
const PRIMARY = IS_MAC ? 'meta' : 'control';

function registerEditor(root: Element, run: (action: CodeKeyAction) => void): () => void {
  const onKeyDown = (event: Event) => {
    if (!(event instanceof KeyboardEvent) || !(event.target instanceof Element)) return;
    // 输入法选词时的回车、方向键归输入法
    if (event.defaultPrevented || event.isComposing) return;
    const action = codeKeyAction(
      {
        code: event.code,
        control: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
        meta: event.metaKey,
        repeat: event.repeat,
        composing: false,
        defaultPrevented: false,
      },
      event.target,
      PRIMARY,
    );
    if (action === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    run(action);
  };
  root.addEventListener('keydown', onKeyDown);
  return () => root.removeEventListener('keydown', onKeyDown);
}

const WIRING = {
  registerEditor,
  useFindShortcut: valueHook({
    keys: IS_MAC ? ['⌘', 'F'] : ['Ctrl', 'F'],
    aria: IS_MAC ? 'Meta+F' : 'Control+F',
  }),
  useColorScheme: valueHook('light'),
  t: translator(zh),
} as unknown as ViewerProps;

export function CodeView({
  text,
  name,
  wrap = true,
}: {
  readonly text: string;
  /** 文件名：按后缀认语言 */
  readonly name: string;
  readonly wrap?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const onLoadFailure = useCallback(() => setFailed(true), []);
  if (failed)
    return (
      <div className="kw-code-fallback">
        <TextView text={text} wrap={wrap} />
      </div>
    );
  return (
    <div className="kw-code-view">
      <CodeViewer {...WIRING} code={text} path={name} wrap={wrap} onLoadFailure={onLoadFailure} />
    </div>
  );
}
