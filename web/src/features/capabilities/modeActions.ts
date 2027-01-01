/**
 * 状态对应的动作（管理后台插件、技能列表的操作列）：状态列只显示现在是什么，改状态都是这里的动作。
 * 上架、下架直接露出来；「默认安装」是上架的一个选项，上架时在对话框里选，之后在行尾「…」里改，没上架的没有这一项。「默认固定到「插件」下方」也在「…」里，
 * 固定的同时设为默认安装（没装的人点了用不了），取消默认安装、下架就不再固定；技能没有固定（不给 pinned）。
 * 会影响成员手上有没有的先确认，写清影响谁。
 */
import type { RowAction } from '../admin/common';

/** 未上架、已上架（成员自己装）、已上架并默认安装 */
export type Mode = 'off' | 'optional' | 'on';

export interface ModeActions {
  /** 直接露出来的 */
  readonly main: RowAction;
  /** 收进行尾「…」的 */
  readonly more: readonly RowAction[];
}

export interface ModeChange {
  readonly mode?: Mode;
  readonly pinned?: boolean;
}

/** 系统级插件（管整套部署的，不分成员装没装）：只有启用、停用 */
export function systemActions(title: string, mode: Mode, save: (mode: Mode) => void): RowAction {
  return mode === 'off'
    ? { key: 'enable', label: '启用', onClick: () => save('on') }
    : {
        key: 'disable',
        label: '停用',
        confirm: `停用「${title}」？对整个平台、所有人生效；配置过的内容留着，再启用就恢复`,
        onClick: () => save('off'),
      };
}

export function modeActions(
  title: string,
  { mode, pinned }: { readonly mode: Mode; readonly pinned?: boolean },
  save: (change: ModeChange) => void,
  /** 打开上架对话框 */
  publish: () => void,
): ModeActions {
  if (mode === 'off') return { main: { key: 'publish', label: '上架', onClick: publish }, more: [] };
  const main: RowAction = {
    key: 'off',
    label: '下架',
    confirm: `下架「${title}」？已经装了的成员也用不了`,
    onClick: () => save({ mode: 'off' }),
  };
  const preinstall: RowAction =
    mode === 'on'
      ? {
          key: 'optional',
          label: '取消默认安装',
          confirm: `取消默认安装「${title}」？没有自己装过的成员就没有它了，要用得去市场里装${pinned ? '；也不再默认固定到「插件」下方' : ''}`,
          onClick: () => save({ mode: 'optional' }),
        }
      : {
          key: 'on',
          label: '设为默认安装',
          confirm: `把「${title}」设为默认安装？还没装的成员也会装上，不想用的可以自己卸；自己卸载过的不会再装`,
          onClick: () => save({ mode: 'on' }),
        };
  if (pinned === undefined) return { main, more: [preinstall] };
  const pin: RowAction = pinned
    ? {
        key: 'unpin',
        label: '取消默认固定',
        confirm: `不再给所有人固定「${title}」？自己固定过的成员还留着，插件也照样装着`,
        onClick: () => save({ pinned: false }),
      }
    : {
        key: 'pin',
        label: '默认固定到「插件」下方',
        confirm:
          mode === 'on'
            ? `把「${title}」默认固定到「插件」下方？能用它的成员侧栏里都会有，不想要的可以自己取消`
            : `把「${title}」默认固定到「插件」下方？会同时设为默认安装，还没装的成员也会装上；不想要的可以自己取消固定、自己卸`,
        onClick: () => save({ pinned: true }),
      };
  return { main, more: [preinstall, pin] };
}
