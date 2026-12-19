/**
 * 对话头角上的「文件」：打开这段对话的文件页（官方文件页，已开着就聚焦它）。快捷键同右侧工作区：网页 ⌥⌘P，
 * 桌面端（Electron 里）再加 ⌘P（照官方桌面端；网页上 ⌘P 是浏览器的打印）。
 */
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { FolderOpen } from '@openai/apps-sdk-ui/components/Icon';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import { openFilesPageIn } from './pane';

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const DESKTOP = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);
const SHORTCUT = DESKTOP ? (MAC ? '⌘P' : 'Ctrl+P') : MAC ? '⌥⌘P' : 'Ctrl+Alt+P';

export function FilesButton({ conversationId }: { readonly conversationId: string }) {
  return (
    <Tooltip content={`工作文件夹里的文件（${SHORTCUT}）`} compact>
      <Button
        color="secondary"
        variant="ghost"
        size="sm"
        uniform
        aria-label="文件"
        onClick={() => openFilesPageIn(conversationId)}
      >
        <FolderOpen />
      </Button>
    </Tooltip>
  );
}
