/**
 * 查权限（资源授权页最上面一条）：选一个人、一档、一个资源，答能不能、为什么。原来要自己在授权表里拼「这个人在哪个部门、
 * 部门授了哪个目录、目录里有哪个库」，答不了「某人能不能编辑某个库」。结论由服务端按判定器同一套规则算（grants/explain）。
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ACTIONS, explainAccess, splitKey, type Action } from '../../../api/workspace';
import { FilterSelect } from '../../../ui/FilterSelect';
import { StatusDot } from '../../../ui/StatusDot';
import { TreeSelect } from '../../../ui/TreeSelect';
import { KEYS } from '../queries';
import { subjectNodes } from './form';
import type { Directory } from './labels';
import { verdictOf } from './reasons';
import { resourceTree } from './resourceTree';

export function CheckBar({ dir }: { readonly dir: Directory }) {
  const [user, setUser] = useState('');
  const [action, setAction] = useState<Action>('use');
  const [resource, setResource] = useState('');
  const people = useMemo(() => subjectNodes('user', dir), [dir]);
  const tree = useMemo(() => resourceTree(dir), [dir]);
  const userId = user ? splitKey(user).id : '';
  const result = useQuery({
    queryKey: [...KEYS.grants, 'explain', userId, resource],
    queryFn: () => explainAccess(userId, resource),
    enabled: Boolean(userId && resource),
  });
  const verdict = result.data ? verdictOf(result.data, action, dir) : undefined;
  return (
    <section className="kw-grants-check" aria-label="查权限">
      <span className="kw-grants-check-title">查权限</span>
      <div className="kw-grants-check-person" role="group" aria-label="查谁">
        <TreeSelect
          aria-label="查谁"
          nodes={people}
          value={user}
          onChange={setUser}
          placeholder="选一个成员"
          searchPlaceholder="搜索成员"
          emptyMessage="没有匹配的成员"
        />
      </div>
      <span className="kw-secondary">能不能</span>
      <FilterSelect<Action>
        label="哪一档"
        width={96}
        options={ACTIONS}
        value={action}
        onChange={(next) => setAction(next ?? 'use')}
      />
      <div className="kw-grants-check-resource" role="group" aria-label="查哪个资源">
        <TreeSelect
          aria-label="查哪个资源"
          nodes={tree}
          value={resource}
          onChange={setResource}
          placeholder="选一个资源"
          searchPlaceholder="搜索资源"
          emptyMessage="没有匹配的资源"
        />
      </div>
      {verdict ? (
        <span className="kw-grants-verdict">
          <StatusDot tone={verdict.allowed ? 'success' : 'error'}>
            {verdict.allowed ? '能' : '不能'}
          </StatusDot>
          <span className="kw-secondary">{verdict.text}</span>
        </span>
      ) : result.isError ? (
        <span className="kw-secondary">没能查到，请稍后重试</span>
      ) : null}
    </section>
  );
}
