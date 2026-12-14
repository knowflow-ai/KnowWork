/**
 * 按资源看（资源授权页）：左边按类型列出资源（知识库按目录成树），选一个，右边列出谁能访问、哪一档、从哪来。
 * 直接授在这个资源上的可以在这里撤销；继承来的（目录、通配上的）要到来源那里改，空间角色自带的要改角色。
 */
import { Fragment, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listHolders, revokeGrant, type AccessReason } from '../../../api/workspace';
import { cx } from '../../../ui/cx';
import { Empty } from '../../../ui/Empty';
import { Skeleton } from '../../../ui/Skeleton';
import { Table, type Column } from '../../../ui/Table';
import type { TreeSelectNode } from '../../../ui/TreeSelect';
import { RowActions } from '../common';
import { KEYS } from '../queries';
import { useAction } from '../useAction';
import { resourceIcon } from './icons';
import { Labeled } from './Labeled';
import { actionLabel, resourceLabel, subjectLabel, type Directory } from './labels';
import { holderFrom } from './reasons';
import { resourceTree } from './resourceTree';

function NavNodes({
  nodes,
  depth,
  value,
  onSelect,
}: {
  readonly nodes: readonly TreeSelectNode[];
  readonly depth: number;
  readonly value: string;
  readonly onSelect: (key: string) => void;
}) {
  return nodes.map((node) => (
    <Fragment key={node.key}>
      {node.selectable === false ? (
        <div
          className={cx('kw-grants-nav-group', depth === 0 ? 'is-type' : undefined)}
          style={{ paddingLeft: 8 + depth * 16 }}
        >
          {node.label}
        </div>
      ) : (
        <button
          type="button"
          className={cx('kw-grants-nav-item', value === node.key ? 'is-active' : undefined)}
          style={{ paddingLeft: 8 + depth * 16 }}
          aria-current={value === node.key ? 'true' : undefined}
          onClick={() => onSelect(node.key)}
        >
          {node.icon ? <span className="kw-grants-nav-icon">{node.icon}</span> : null}
          <span>{node.label}</span>
        </button>
      )}
      <NavNodes nodes={node.children} depth={depth + 1} value={value} onSelect={onSelect} />
    </Fragment>
  ));
}

function Holders({ resource, dir }: { readonly resource: string; readonly dir: Directory }) {
  const holders = useQuery({
    queryKey: [...KEYS.grants, 'holders', resource],
    queryFn: () => listHolders(resource),
  });
  const revoke = useAction((h: AccessReason) => revokeGrant(h.subject, h.resource), {
    invalidate: [KEYS.grants],
    success: '已撤销授权',
    failure: '没能撤销，请稍后重试',
  });
  const label = resourceLabel(resource, dir);
  const rows = holders.data ?? [];
  const columns: readonly Column<AccessReason>[] = [
    { key: 'who', title: '谁', ellipsis: true, render: (h) => <Labeled {...subjectLabel(h.subject, dir)} /> },
    { key: 'action', title: '权限', width: 90, render: (h) => actionLabel(h.action) },
    {
      key: 'from',
      title: '来自',
      ellipsis: true,
      render: (h) => <span className="kw-secondary">{holderFrom(h, dir)}</span>,
    },
    {
      key: 'more',
      title: '',
      width: 80,
      render: (h) =>
        !h.isDefault && h.resource === resource ? (
          <RowActions
            actions={[
              {
                key: 'revoke',
                label: '撤销',
                danger: true,
                confirm: '撤销这条授权？对方将立即失去对应权限。',
                onClick: () => void revoke.run(h),
              },
            ]}
          />
        ) : null,
    },
  ];
  return (
    <section className="kw-grants-panel" aria-label={`${label.name} · 谁能访问`}>
      <div className="kw-grants-panel-head">
        <span className="kw-grants-panel-icon">{resourceIcon(resource)}</span>
        <span className="kw-grants-panel-title">
          <span>{label.name} · 谁能访问</span>
          <span className="kw-secondary">
            {label.type}
            {holders.data ? ` · 对它生效的 ${rows.length} 条` : ''}
          </span>
        </span>
      </div>
      {holders.isPending ? (
        <Skeleton rows={4} />
      ) : (
        <Table<AccessReason>
          rowKey={(h) => `${h.subject}|${h.resource}`}
          columns={columns}
          rows={rows}
          pageSize={false}
          empty={holders.isError ? '没能加载，请刷新重试' : '还没有人能访问'}
        />
      )}
      <p className="kw-secondary kw-grants-note">
        继承来的要到来源那里改（目录、「全部」这类授权在「全部授权」里）；空间角色自带的权限要改成员的角色。
      </p>
    </section>
  );
}

export function ByResource({ dir }: { readonly dir: Directory }) {
  const tree = useMemo(() => resourceTree(dir), [dir]);
  const [selected, setSelected] = useState('');
  return (
    <div className="kw-grants-split">
      <nav className="kw-grants-nav" aria-label="资源">
        <NavNodes nodes={tree} depth={0} value={selected} onSelect={setSelected} />
      </nav>
      {selected ? (
        <Holders resource={selected} dir={dir} />
      ) : (
        <Empty title="选一个资源" description="看谁能访问它、哪一档、权限从哪来" />
      )}
    </div>
  );
}
