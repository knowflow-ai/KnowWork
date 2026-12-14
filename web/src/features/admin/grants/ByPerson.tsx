/**
 * 按人看（资源授权页）：选一个成员，列出这个人能访问的全部资源、哪一档、经谁授的（直接、所在部门或用户组、角色自带）。
 * 授在目录上的照目录列，不展开成里面的库；要看某个库具体能不能，用最上面的「查权限」。
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listAccessOf, splitKey, type AccessReason } from '../../../api/workspace';
import { Empty } from '../../../ui/Empty';
import { Skeleton } from '../../../ui/Skeleton';
import { Table, type Column } from '../../../ui/Table';
import { TreeSelect } from '../../../ui/TreeSelect';
import { KEYS } from '../queries';
import { subjectNodes } from './form';
import { resourceIcon } from './icons';
import { Labeled } from './Labeled';
import { actionLabel, type Directory } from './labels';
import { accessResource, reasonText } from './reasons';

function Access({ userId, dir }: { readonly userId: string; readonly dir: Directory }) {
  const access = useQuery({
    queryKey: [...KEYS.grants, 'access', userId],
    queryFn: () => listAccessOf(userId),
  });
  // 自己授的在前，角色自带的在后
  const rows = [...(access.data ?? [])].sort((a, b) => Number(a.isDefault) - Number(b.isDefault));
  const columns: readonly Column<AccessReason>[] = [
    {
      key: 'resource',
      title: '资源',
      ellipsis: true,
      render: (r) => {
        const label = accessResource(r.resource, r.action, dir);
        return <Labeled kind={label.type} name={label.name} icon={resourceIcon(r.resource)} />;
      },
    },
    { key: 'action', title: '权限', width: 90, render: (r) => actionLabel(r.action) },
    {
      key: 'from',
      title: '来自',
      ellipsis: true,
      render: (r) => <span className="kw-secondary">{reasonText(r, dir)}</span>,
    },
  ];
  if (access.isPending) return <Skeleton rows={4} />;
  return (
    <Table<AccessReason>
      rowKey={(r) => `${r.subject}|${r.resource}`}
      columns={columns}
      rows={rows}
      pageSize={false}
      empty={access.isError ? '没能加载，请刷新重试' : '这个成员还没有任何资源的权限'}
    />
  );
}

/** initialUser：从成员页「看能访问什么」带过来的成员编号 */
export function ByPerson({ dir, initialUser }: { readonly dir: Directory; readonly initialUser?: string }) {
  const [user, setUser] = useState(initialUser ? `user:${initialUser}` : '');
  const people = useMemo(() => subjectNodes('user', dir), [dir]);
  return (
    <div className="kw-grants-person">
      <div className="kw-grants-person-pick" role="group" aria-label="看谁">
        <TreeSelect
          aria-label="看谁"
          nodes={people}
          value={user}
          onChange={setUser}
          placeholder="选一个成员"
          searchPlaceholder="搜索成员"
          emptyMessage="没有匹配的成员"
        />
      </div>
      {user ? (
        <Access userId={splitKey(user).id} dir={dir} />
      ) : (
        <Empty title="选一个成员" description="列出这个成员能访问的全部资源和原因" />
      )}
    </div>
  );
}
