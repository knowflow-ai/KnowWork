/**
 * 带档位的「给谁用」：选给哪些对象（全体成员、组织架构、部门、用户组、人），每个对象再选一档（使用、编辑、管理，高档含低档）。
 * 插件在这里一处定谁能用、谁能改共享数据、谁能审批（方案 tech-design-shared-host-plugins 3.5.1）；存的是这个资源上的全部
 * 显式授权，整体替换，资源授权页照样看得到、撤得掉。选对象的控件和「给谁用」（UsersSelect）同一个。
 * 只有一档的资源（预置插件只有使用）不显示定档那一栏，用法和插件一致。
 */
import { useMemo, useState } from 'react';
import { Select } from '@openai/apps-sdk-ui/components/Select';
import type { Action } from '../../../api/workspace';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { Field } from '../../../ui/Field';
import { TreeSelect, type TreeSelectNode } from '../../../ui/TreeSelect';
import { EVERYONE, useSubjectTree } from './users';

export interface TieredGrant {
  readonly subject: string;
  readonly action: Action;
}

/** 这类资源能授哪几档、各叫什么（各类资源自己说清在它上面是什么意思，例如插件的管理是审批；预置插件只有使用） */
export type TierLabels = Readonly<Partial<Record<Action, string>>>;

/** 树里每个可选对象的名字（选中后在下面逐个列出来定档） */
function labelsOf(
  nodes: readonly TreeSelectNode[],
  into: Map<string, string> = new Map(),
): Map<string, string> {
  for (const node of nodes) {
    if (node.selectable !== false) into.set(node.key, node.label);
    labelsOf(node.children, into);
  }
  return into;
}

function effectOf(subjects: readonly string[]): string {
  if (subjects.length === 0) return '不选就只有管理员能用。';
  if (subjects.includes(EVERYONE)) return '全体成员都能用，下面再给个别对象更高的档。';
  return '只有选中的对象和管理员能用，其他成员不再能用。';
}

export function TieredUsersDialog({
  title,
  initial,
  tiers,
  help,
  pending,
  onSave,
  onClose,
}: {
  readonly title: string;
  readonly initial: readonly TieredGrant[];
  readonly tiers: TierLabels;
  /** 三档在这类资源上是什么意思，写在档位下面 */
  readonly help?: string;
  readonly pending: boolean;
  /** 返回是否保存成功 */
  readonly onSave: (grants: TieredGrant[]) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const nodes = useSubjectTree();
  const names = useMemo(() => labelsOf(nodes), [nodes]);
  const [grants, setGrants] = useState<TieredGrant[]>([...initial]);
  const subjects = grants.map((grant) => grant.subject);
  const options = (Object.keys(tiers) as Action[]).map((value) => ({ value, label: tiers[value] ?? value }));
  const single = options.length === 1;
  // 新选的对象默认最低一档，已经选了的保留它的档
  const lowest: Action = options[0]?.value ?? 'use';
  const pick = (next: string[]) =>
    setGrants(
      next.map((subject) => grants.find((grant) => grant.subject === subject) ?? { subject, action: lowest }),
    );
  const setTier = (subject: string, action: Action) =>
    setGrants(grants.map((grant) => (grant.subject === subject ? { subject, action } : grant)));
  const submit = async () => {
    if (await onSave(grants)) onClose();
  };
  return (
    <Dialog
      title={title}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="保存" loading={pending} onCancel={onClose} />}
    >
      <Field label="给谁用" help={`${effectOf(subjects)}所有者本来就能用全部。`}>
        <TreeSelect
          multiple
          // 各对象各定一档：选了全体成员，部门、用户组、成员照样能选来给更高的档（不当成「已包含」）
          independent={!single}
          aria-label="给谁用"
          nodes={nodes}
          value={subjects}
          onChange={pick}
          placeholder="只有管理员"
          searchPlaceholder="搜索部门、用户组或成员"
          emptyMessage="没有匹配的对象"
        />
      </Field>
      {grants.length > 0 && !single ? (
        <Field label="档位" help={help}>
          <ul className="kw-tiered-users">
            {grants.map((grant) => {
              const name =
                grant.subject === EVERYONE ? '全体成员' : (names.get(grant.subject) ?? grant.subject);
              return (
                <li key={grant.subject} className="kw-tiered-users-row">
                  <span className="kw-tiered-users-name">{name}</span>
                  <Select
                    size="sm"
                    aria-label={`${name}的档位`}
                    options={options}
                    value={grant.action}
                    onChange={(option) => setTier(grant.subject, option.value as Action)}
                  />
                </li>
              );
            })}
          </ul>
        </Field>
      ) : null}
    </Dialog>
  );
}
