/**
 * 管理后台总览（2026-12-11 起是后台的默认落点）：进后台先看到要处理的事、运行状况、最近 7 天的数和
 * 常用操作。都是现有数据换一种呈现：待审的技能与插件、问答大盘的数、运行面板与模型的状态；扩展的待办（例如知识缺口）
 * 经插槽 admin.overview.todo 接进来。
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { getInsights } from '../../../api/insights';
import { useWorkspaceStore } from '../../../stores/workspace';
import { useMyWorkspaces } from '../../auth/queries';
import { useIsSystemAdmin } from '../../brand/queries';
import { Skeleton } from '../../../ui/Skeleton';
import { AdminPage } from '../AdminPage';
import { InsightMetrics } from '../insights/InsightsPage';
import { useMembers } from '../queries';
import { Health } from './Health';
import { useTodos } from './todos';

const ACTIONS: readonly { readonly to: string; readonly label: string; readonly system?: boolean }[] = [
  { to: '/admin/members', label: '添加成员' },
  { to: '/admin/grants', label: '给资源授权' },
  { to: '/admin/models', label: '接入模型', system: true },
  { to: '/admin/audit', label: '查审计日志' },
];

function Todos({ todos }: { readonly todos: ReturnType<typeof useTodos> }) {
  return (
    <section className="kw-overview-section">
      <h2>需要处理</h2>
      {todos.length === 0 ? (
        <p className="kw-secondary">眼下没有要处理的事</p>
      ) : (
        <ul className="kw-overview-list">
          {todos.map((item) => (
            <li key={item.key} className="kw-overview-todo">
              <span className="kw-overview-todo-count kw-num">{item.count}</span>
              <span className="kw-overview-todo-text">
                <span>{item.label}</span>
                {item.sub ? <span className="kw-secondary">{item.sub}</span> : null}
              </span>
              <Link to={item.to}>{item.go}</Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function OverviewPage() {
  const insights = useQuery({ queryKey: ['admin', 'insights', 7], queryFn: () => getInsights(7) });
  const todos = useTodos(insights.data);
  const members = useMembers();
  const workspaces = useMyWorkspaces();
  const system = useIsSystemAdmin();
  const workspaceId = useWorkspaceStore((s) => s.id);
  const workspace = workspaces.data?.find((w) => w.id === workspaceId);
  const description = [
    workspace?.name,
    members.data ? `${members.data.length} 名成员` : undefined,
    '下面的数字是最近 7 天的',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <AdminPage title="总览" description={description}>
      <div className="kw-overview">
        <Todos todos={todos} />
        {system.data ? <Health /> : null}
        <section className="kw-overview-section">
          <div className="kw-overview-head">
            <h2>最近 7 天</h2>
            <Link to="/admin/insights">看问答大盘</Link>
          </div>
          {insights.data ? (
            <InsightMetrics data={insights.data} />
          ) : insights.isError ? (
            <p className="kw-secondary">没能加载最近 7 天的数，请稍后刷新重试</p>
          ) : (
            <Skeleton rows={2} />
          )}
        </section>
        <section className="kw-overview-section">
          <h2>常用操作</h2>
          <div className="kw-overview-actions">
            {ACTIONS.filter((action) => !action.system || system.data).map((action) => (
              <Link key={action.to} className="kw-overview-action" to={action.to}>
                {action.label}
              </Link>
            ))}
          </div>
        </section>
      </div>
    </AdminPage>
  );
}
