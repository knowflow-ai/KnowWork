/**
 * 权限来由写成人话（资源授权页的「查权限」「按资源」「按人」，接口见 api/workspace.ts 的 AccessReason）：
 * 经谁授的（直接授予、部门、用户组、角色自带）、授在什么上（继承自目录、授在「全部知识库」这类通配上）。
 */
import {
  ACTIONS,
  roleLabel,
  splitKey,
  type AccessExplanation,
  type AccessReason,
  type Action,
} from '../../../api/workspace';
import { actionLabel, resourceLabel, subjectLabel, type Directory } from './labels';

/** 空间本身（成员、组织与授权的管理权），空间角色自带，资源名单独写 */
export const WORKSPACE_RESOURCE = 'workspace';

const rank = (action: string): number => ACTIONS.findIndex((a) => a.value === action) + 1;

/** 经谁授的：按人看时的「来自」 */
export function sourceOf(reason: AccessReason, dir: Directory): string {
  const { kind, id } = splitKey(reason.subject);
  if (kind === 'role')
    return reason.isDefault ? `角色「${roleLabel(id)}」自带` : `授给角色「${roleLabel(id)}」`;
  if (kind === 'user') return '直接授予';
  const subject = subjectLabel(reason.subject, dir);
  return `所在${subject.kind}「${subject.name}」`;
}

/** 授在什么上：资源本身的不写；上级目录写继承自哪个目录；通配写授在哪一类全部上 */
export function grantedOn(reason: AccessReason, dir: Directory): string {
  if (reason.via) {
    const upper = resourceLabel(reason.via, dir);
    return `继承自${upper.type}「${upper.name}」`;
  }
  if (reason.resource.endsWith('*')) return `授在「${resourceLabel(reason.resource, dir).name}」上`;
  return '';
}

/** 按资源看时的「来自」：角色自带的写自带，其余写授在什么上，直接授在这个资源上的写直接授予 */
export function holderFrom(reason: AccessReason, dir: Directory): string {
  if (reason.isDefault) {
    const { id } = splitKey(reason.subject);
    return id === 'owner' ? '空间所有者自带，所有资源都能管理' : `角色「${roleLabel(id)}」自带`;
  }
  return grantedOn(reason, dir) || '直接授予';
}

/** 一条原因写全：经谁、授在什么上 */
export function reasonText(reason: AccessReason, dir: Directory): string {
  return [sourceOf(reason, dir), grantedOn(reason, dir)].filter(Boolean).join('，');
}

export interface Verdict {
  readonly allowed: boolean;
  readonly text: string;
}

/** 查权限的结论：能不能，加上最有力的那条原因（档位最高的） */
export function verdictOf(result: AccessExplanation, wanted: Action, dir: Directory): Verdict {
  if (result.systemAdmin) return { allowed: true, text: '系统管理员，什么都能做' };
  const best = [...result.reasons].sort((a, b) => rank(b.action) - rank(a.action))[0];
  if (!best || !result.level) return { allowed: false, text: '没有任何授权覆盖这个资源' };
  const allowed = rank(result.level) >= rank(wanted);
  const head = allowed ? `有「${actionLabel(best.action)}」` : `只有「${actionLabel(best.action)}」`;
  return { allowed, text: `${head}：${reasonText(best, dir)}` };
}

/** 按人看时资源那一列：空间本身按档位写清能做什么（使用是看成员和组织，编辑以上是管成员、组织与授权） */
export function accessResource(
  resource: string,
  action: string,
  dir: Directory,
): { readonly type: string; readonly name: string } {
  if (resource === WORKSPACE_RESOURCE) {
    return {
      type: '空间',
      name: action === 'use' ? '这个空间（看成员和组织）' : '这个空间（管成员、组织与授权）',
    };
  }
  const label = resourceLabel(resource, dir);
  return { type: label.type, name: label.name };
}
