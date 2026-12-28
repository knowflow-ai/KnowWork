/**
 * 官方控件库的转接：官方组件写的 `@deepseek-ai/dsh-client-ui-primitives/client`
 * 在包里指向官方客户端专用的模块加载格式（window.__ModuleLoader__），浏览器直接用不了；vite.config.ts 把这个入口指到这里，
 * 这里按名字从控件库源码转出官方组件用到的那些（只转用到的，控件库总入口会把用不到的整套控件都拉进来）。
 * 官方组件用到这里没有的名字时构建会报「没有导出」，照控件库 src/client/index.ts 找到源文件补上。
 */
export * from '@deepseek-ai/dsh-client-ui-primitives/src/client/icons/index.tsx';
export {
  ICON_SYMBOLS,
  ICON_ARTWORK,
  iconSymbolId,
} from '@deepseek-ai/dsh-client-ui-primitives/src/client/icons/artwork.ts';
export { AnimatedRows } from '@deepseek-ai/dsh-client-ui-primitives/src/client/AnimatedRows.tsx';
export { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx';
export { CODE_HIGHLIGHT_EXTENSIONS, languageForPath } from '@deepseek-ai/dsh-util-code-language';
export { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Checkbox.tsx';
export { HoverCard } from '@deepseek-ai/dsh-client-ui-primitives/src/client/HoverCard.tsx';
export { HoverCardGroup } from '@deepseek-ai/dsh-client-ui-primitives/src/client/HoverCardGroup.tsx';
export { MarqueeText, useHoverMarquee } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Marquee.tsx';
export { Menu } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Menu.tsx';
export { Modal } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Modal.tsx';
export { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx';
export { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx';
export { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Tooltip.tsx';
export { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/src/client/clipboard.ts';
export { relativeTime } from '@deepseek-ai/dsh-client-ui-primitives/src/client/relative-time.ts';
export { useRowDragPreview } from '@deepseek-ai/dsh-client-ui-primitives/src/client/useRowDragPreview.ts';
export {
  MenuSurface,
  MENU_TRANSITION_MS,
} from '@deepseek-ai/dsh-client-ui-primitives/src/client/MenuSurface.tsx';
export {
  FileTypeIcon,
  classifyFileType,
} from '@deepseek-ai/dsh-client-ui-primitives/src/client/FileTypeIcon.tsx';
export { PathLabel } from '@deepseek-ai/dsh-client-ui-primitives/src/client/PathLabel.tsx';
export { GuideArtworkFiles } from '@deepseek-ai/dsh-client-ui-primitives/src/client/guide-artwork.tsx';
export { InlineEditor } from '@deepseek-ai/dsh-client-ui-primitives/src/client/InlineEditor.tsx';
export { ShortcutKeys } from '@deepseek-ai/dsh-client-ui-primitives/src/client/ShortcutKeys.tsx';
export { Tag } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Tag.tsx';
export { UserMessageBubble } from '@deepseek-ai/dsh-client-ui-primitives/src/client/UserMessageBubble.tsx';
export { fileSizeText } from '@deepseek-ai/dsh-client-ui-primitives/src/client/file-size.ts';
export { focusWithoutRing } from '@deepseek-ai/dsh-client-ui-primitives/src/client/focus.ts';
export { observeComposition } from '@deepseek-ai/dsh-client-ui-primitives/src/client/keyboard-composition.ts';
export { usePointerGrace } from '@deepseek-ai/dsh-client-ui-primitives/src/client/pointer-grace.ts';
export { useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives/src/client/use-clipboard-copy.ts';
export { useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/src/client/useDismissOnOutsidePointer.ts';
export {
  closeTopModal,
  isBehindModal,
  modalSelector,
  useModalLayer,
} from '@deepseek-ai/dsh-client-ui-primitives/src/client/useModalLayer.ts';
// 官方的 Markdown（回答正文也用它，features/chat/components/Markdown.tsx）
export { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx';
export { extractMarkdownPlainText } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/plain-text.ts';
