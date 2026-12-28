/** 扩展给技能加的动作（插槽 skills.item.actions、admin.skills.item.actions）：几个扩展给的合成一份，对话框一起画 */
import { Fragment, type ReactNode } from 'react';
import { skillKind, type Skill } from '../../api/skills';
import { slotItems } from '../../slots/registry';
import type { RowAction } from '../admin/common';

/** 登记的个数在启动时就定了，每次渲染都全调一遍，钩子的先后不变 */
export function useItemActions(slot: 'skills.item.actions' | 'admin.skills.item.actions'): {
  readonly actionsOf: (skill: Skill) => readonly RowAction[];
  readonly dialogs: ReactNode;
} {
  const all = slotItems(slot).map((item) => item.useActions());
  return {
    actionsOf: (skill) =>
      all.flatMap((item) => item.actionsOf({ id: skill.id, name: skill.name, kind: skillKind(skill) })),
    dialogs: all.map((item, index) => <Fragment key={index}>{item.dialog}</Fragment>),
  };
}
