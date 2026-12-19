/**
 * 官方会话区给扩展留的席位（renderSlot）由我们这边填：
 * - 行上的快捷按钮（sidebar.workspaces.session.row.action）：官方的归档、置顶按钮，顺序同官方桌面端（…、归档、置顶）；
 * - 行尾（sidebar.session.row.trailing）：来源标记，IM 私聊来的写平台、在用户设备上执行的写「本机」、带会话预设的写预设名；
 * - 行首（sidebar.session.row.leading）：这段对话有在跑的定时任务时一个时钟（官方只在行空闲时把这一格交出来）；
 *   悬浮卡片里的一段（sidebar.session.row.hover）：列这些任务，照官方 dsh-client-ui-schedule 的 SessionScheduleMark、
 *   SessionScheduleHover（规则在 scheduleFacts.ts，任务的写法同定时任务页）；
 * - 官方选文件夹流程那一格（sidebar.workspaces.directoryFlow）不用：区头「添加文件夹」直接交给桌面端扩展。
 * 「…」按钮（renderFactorySlot 的 contextMenu.button）用官方右键菜单包的按钮。
 */
import type { ReactNode } from 'react';
import type { WorkspaceBrowserProps } from '@deepseek-ai/dsh-client-ui-workspace/src/client/contract/slots.ts';
import { ArchiveSessionRowButton } from '@deepseek-ai/dsh-client-ui-workspace/src/client/session-actions/ArchiveSession.tsx';
import { PinSessionRowButton } from '@deepseek-ai/dsh-client-ui-workspace/src/client/session-actions/PinSession.tsx';
import { DEVICE_SOURCE, type ConversationSummary } from '../../api/conversations';
import type { ScheduleTask } from '../../api/schedules';
import { renderContextMenuButton } from '../../official/contextMenu';
import { valueHook } from '../../official/store';
import { slotItems } from '../../slots/registry';
import { ScheduleHover, ScheduleMark } from './ScheduleMarks';
import type { SessionActions } from './useSessionActions';
import { sidebarT } from './wording';

/** 来源标记：IM 机器人里私聊来的对话标平台；在用户设备上执行的标「本机」 */
const SOURCES: Readonly<Record<string, string>> = {
  wecom: '企业微信',
  feishu: '飞书',
  dingtalk: '钉钉',
  [DEVICE_SOURCE]: '本机',
};

export function sourceMark(item: ConversationSummary | undefined, hideDevice: boolean): string | undefined {
  if (item === undefined) return undefined;
  if (item.source === DEVICE_SOURCE && hideDevice) return undefined;
  return (
    SOURCES[item.source] ??
    (item.preset ? slotItems('chat.presets').find((preset) => preset.key === item.preset)?.label : undefined)
  );
}

export interface RowSlotContext {
  readonly actions: SessionActions;
  readonly lookup: (sessionId: string) => ConversationSummary | undefined;
  readonly pinned: ReadonlySet<string>;
  readonly archived: ReadonlySet<string>;
  /** 在文件夹分组里的本机对话不再写「本机」（分组已经说明了） */
  readonly grouped: ReadonlySet<string>;
  /** 每段对话在跑的定时任务（scheduleFacts.ts）：行首的时钟、悬浮卡片里的任务 */
  readonly schedules: ReadonlyMap<string, readonly ScheduleTask[]>;
}

type RowActionProps = Parameters<typeof PinSessionRowButton>[0];
type ArchiveProps = Parameters<typeof ArchiveSessionRowButton>[0];
const allowed = () => true;

export function makeRenderSlot(context: RowSlotContext): WorkspaceBrowserProps['renderSlot'] {
  const usePinned = valueHook(context.pinned);
  const useArchived = valueHook(context.archived);
  const render = (name: string, props: Record<string, unknown>): ReactNode => {
    const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
    switch (name) {
      case 'sidebar.workspaces.session.row.action': {
        const base = {
          sessionId,
          displayTitle: String(props.displayTitle ?? ''),
          t: sidebarT,
          useSessionAccess: allowed,
        };
        return (
          <>
            <ArchiveSessionRowButton
              {...(base as unknown as ArchiveProps)}
              useArchived={useArchived as ArchiveProps['useArchived']}
              archiveSession={(id) => context.actions.archiveSession(id, String(props.displayTitle ?? ''))}
              unarchiveSession={(id) => void context.actions.unarchiveSession(id)}
            />
            <PinSessionRowButton
              {...(base as unknown as RowActionProps)}
              usePinned={usePinned as RowActionProps['usePinned']}
              useArchived={useArchived as RowActionProps['useArchived']}
              pinSession={context.actions.pinSession}
              unpinSession={context.actions.unpinSession}
            />
          </>
        );
      }
      case 'sidebar.session.row.leading': {
        const tasks = context.schedules.get(sessionId);
        return tasks?.length ? <ScheduleMark count={tasks.length} /> : null;
      }
      case 'sidebar.session.row.hover': {
        const tasks = context.schedules.get(sessionId);
        return tasks?.length ? <ScheduleHover tasks={tasks} /> : null;
      }
      case 'sidebar.session.row.trailing': {
        const mark = sourceMark(context.lookup(sessionId), context.grouped.has(sessionId));
        return mark ? <span className="kw-session-source">{mark}</span> : null;
      }
      default:
        return null;
    }
  };
  return render as WorkspaceBrowserProps['renderSlot'];
}

export const renderFactorySlot = ((name: string, props: Parameters<typeof renderContextMenuButton>[0]) =>
  name === 'contextMenu.button'
    ? renderContextMenuButton(props)
    : null) as WorkspaceBrowserProps['renderFactorySlot'];
