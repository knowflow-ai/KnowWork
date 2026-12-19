/**
 * 左栏用官方会话区的中文词典（dsh-client-ui-workspace 的 zh），换成我们产品的说法：官方说「会话」，我们一直说「对话」
 * （新对话、搜索对话、删除对话）；网页端的对话都在云端，官方的「未分组」叫「云端对话」；区头叫「最近」。
 * 另外是提示条的文案与按钮，照官方（@deepseek-ai/dsh-client-ui-workspace 0.2.3-alpha.4 src/client/toast/register.ts）。
 */
import { zh } from '@deepseek-ai/dsh-client-ui-workspace/src/client/locales.ts';
import { translator, type Translate } from '../../official/locale';
import type { RowToastState } from './overlays';

const ours = Object.fromEntries(
  Object.entries(zh as Record<string, string>).map(([key, value]) => [
    key,
    value.replaceAll('会话', '对话').replaceAll('Session ID', '对话编号').replaceAll('未分组', '云端对话'),
  ]),
);

export const sidebarT: Translate = translator(ours, {
  'group.ungrouped': '云端对话',
  'section.sessions': '最近',
  'workspace.defaultName': '云端对话',
  'menu.sessionId': '复制对话编号',
  // 官方叫删除，其实只是从列表移除登记，文件夹与对话都保留（官方的说明也这么写）
  'delete.workspace': '移除工作区',
});

export interface ToastDisplay {
  readonly text: string;
  readonly tone: 'plain' | 'warning' | 'success';
  readonly holdMs?: number;
  readonly actions?: readonly {
    readonly label: string;
    readonly prefix?: string;
    readonly onClick: () => void;
  }[];
}

/** 提示条的样子；归档的带「撤销」，没在看已归档时再带「或 筛选已归档对话」 */
export function toastDisplay(
  notice: RowToastState,
  t: Translate,
  dismiss: () => void,
  handlers: { readonly undoArchive: (sessionId: string) => void; readonly showArchived: () => void },
  archivedVisible: boolean,
): ToastDisplay {
  switch (notice.kind) {
    case 'archived':
    case 'stoppedAndArchived':
      return {
        text: t(`toast.${notice.kind}`),
        tone: 'success',
        holdMs: 6000,
        actions: [
          {
            label: t('toast.archivedUndo'),
            onClick: () => (dismiss(), handlers.undoArchive(notice.sessionId)),
          },
          ...(archivedVisible
            ? []
            : [
                {
                  prefix: t('toast.archivedOr'),
                  label: t('toast.archivedFilter'),
                  onClick: () => (dismiss(), handlers.showArchived()),
                },
              ]),
        ],
      };
    case 'sessionIdCopied':
      return { text: t('toast.sessionIdCopied'), tone: 'success' };
    case 'sessionIdCopyFailed':
      return { text: t('toast.sessionIdCopyFailed'), tone: 'warning' };
    case 'pinFailed':
      return { text: t('toast.pinFailed'), tone: 'warning' };
    case 'unpinFailed':
      return { text: t('toast.unpinFailed'), tone: 'warning' };
    case 'archivedNotOpenable':
      return { text: t('toast.archivedNotOpenable'), tone: 'warning' };
  }
}
