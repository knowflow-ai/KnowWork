/**
 * 定时任务（使用端，2026-12-11 设计稿）：本人在对话里让智能体建的定时任务。每条写多久一次、下次几点、上次结果、结果发到哪，
 * 能立即运行一次、暂停、恢复、删除；新建和改时间在对话里让智能体做（「在对话里新建」带一句开头进新对话）。
 * 任务在宿主上（官方 dsh-schedule），服务端按人转（server 的 schedules/）。按状态分开列：进行中、已暂停、已结束。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { DotsHorizontal, Trash } from '@openai/apps-sdk-ui/components/Icon';
import { Menu } from '@openai/apps-sdk-ui/components/Menu';
import { SegmentedControl } from '@openai/apps-sdk-ui/components/SegmentedControl';
import { Link, useNavigate } from 'react-router';
import type { ScheduleStatus, ScheduleTask } from '../../api/schedules';
import { confirm } from '../../ui/confirmStore';
import { Empty } from '../../ui/Empty';
import { Skeleton } from '../../ui/Skeleton';
import { StatusDot, type Tone } from '../../ui/StatusDot';
import { Table, type Column } from '../../ui/Table';
import { AdminPage, Toolbar } from '../admin/AdminPage';
import { describeRule, formatWhen, zoneOf } from './describe';
import { useMySchedules, useScheduleActions } from './queries';

const VIEWS: readonly { readonly value: ScheduleStatus; readonly label: string }[] = [
  { value: 'active', label: '进行中' },
  { value: 'paused', label: '已暂停' },
  { value: 'ended', label: '已结束' },
];

/** 在对话里新建：带一句开头，用户改成自己要的再发 */
const STARTER = '每周一早上 9 点，';

function lastResult(task: ScheduleTask): { readonly tone: Tone; readonly text: string } {
  if (task.conversationGone) return { tone: 'warning', text: '发起的对话已删除，到点投不出去，可以删掉' };
  if (task.running) return { tone: 'processing', text: '正在执行' };
  if (task.lastDeliveredAt)
    return { tone: 'success', text: `${formatWhen(task.lastDeliveredAt, zoneOf(task))} 已发到对话` };
  return { tone: 'default', text: '还没运行过' };
}

function Destination({ task }: { readonly task: ScheduleTask }) {
  if (task.conversationGone || !task.conversationId) return <span className="kw-secondary">—</span>;
  const title = task.conversationTitle || '未命名对话';
  return (
    <Link to={`/chat/${encodeURIComponent(task.conversationId)}`} className="kw-ellipsis">
      对话「{title}」
    </Link>
  );
}

/** checkedAt：列表取回来的时刻，判断两次投递的最小间隔过没过（渲染时不读时钟；过了间隔再取一次列表就放开） */
function Actions({ task, checkedAt }: { readonly task: ScheduleTask; readonly checkedAt: number }) {
  const { run, setActive, remove } = useScheduleActions();
  const blocked = Boolean(task.runBlockedUntil && new Date(task.runBlockedUntil).getTime() > checkedAt);
  const remove_ = async () => {
    const ok = await confirm({
      title: `删除定时任务「${task.title}」？`,
      description: '任务和它的投递记录一起删；已经发到对话里的消息和对话本身留着。',
      okText: '删除',
      danger: true,
    });
    if (ok) remove.mutate(task.id);
  };
  return (
    <span className="kw-schedule-actions">
      {task.status === 'ended' ? null : (
        <Button
          color="secondary"
          variant="ghost"
          size="sm"
          disabled={task.running || blocked || task.conversationGone}
          loading={run.isPending && run.variables === task.id}
          onClick={() => run.mutate(task.id)}
        >
          立即运行
        </Button>
      )}
      {task.status === 'ended' ? null : (
        <Button
          color="secondary"
          variant="ghost"
          size="sm"
          disabled={task.running}
          onClick={() => setActive.mutate({ id: task.id, active: task.status === 'paused' })}
        >
          {task.status === 'paused' ? '恢复' : '暂停'}
        </Button>
      )}
      <Menu>
        <Menu.Trigger>
          <Button color="secondary" variant="ghost" size="sm" uniform aria-label={`更多操作：${task.title}`}>
            <DotsHorizontal />
          </Button>
        </Menu.Trigger>
        <Menu.Content align="end" minWidth={140}>
          <Menu.Item className="kw-menu-danger" disabled={task.running} onSelect={() => void remove_()}>
            <Trash />
            删除
          </Menu.Item>
        </Menu.Content>
      </Menu>
    </span>
  );
}

export default function SchedulesPage() {
  const navigate = useNavigate();
  const tasks = useMySchedules();
  const [view, setView] = useState<ScheduleStatus>('active');
  const all = tasks.data ?? [];
  const count = (status: ScheduleStatus) => all.filter((task) => task.status === status).length;
  const views = VIEWS.filter((item) => item.value !== 'ended' || count('ended') > 0);
  const rows = all.filter((task) => task.status === view);
  const columns: readonly Column<ScheduleTask>[] = [
    {
      key: 'task',
      title: '任务',
      ellipsis: true,
      render: (task) => (
        <span className="kw-cell-stack">
          <span>{task.title}</span>
          <span className="kw-secondary" title={task.prompt}>
            {task.prompt}
          </span>
        </span>
      ),
    },
    { key: 'rule', title: '多久一次', width: 150, render: (task) => describeRule(task) },
    {
      key: 'next',
      title: '下次运行',
      width: 170,
      render: (task) => (task.status === 'active' ? formatWhen(task.scheduledAt, zoneOf(task)) : '—'),
    },
    {
      key: 'last',
      title: '上次结果',
      width: 220,
      render: (task) => {
        const result = lastResult(task);
        return <StatusDot tone={result.tone}>{result.text}</StatusDot>;
      },
    },
    {
      key: 'to',
      title: '结果发到',
      width: 180,
      ellipsis: true,
      render: (task) => <Destination task={task} />,
    },
    {
      key: 'actions',
      title: '',
      width: 200,
      render: (task) => <Actions task={task} checkedAt={tasks.dataUpdatedAt} />,
    },
  ];
  return (
    <AdminPage
      title="定时任务"
      description="让智能体按时替你做的事。在对话里说「每周一早上 9 点把各组周报合成部门周报」就能建，改时间也在对话里说；这里看下次几点跑、上次投到了没有，也能暂停、立即跑一次。只列你自己建的，任务按你的权限跑。"
    >
      <Toolbar
        left={
          <SegmentedControl<ScheduleStatus> aria-label="看哪些" value={view} onChange={setView}>
            {views.map((item) => (
              <SegmentedControl.Option key={item.value} value={item.value}>
                {item.label} {count(item.value)}
              </SegmentedControl.Option>
            ))}
          </SegmentedControl>
        }
        right={
          <Button
            color="secondary"
            variant="outline"
            onClick={() => navigate('/chat', { state: { text: STARTER } })}
          >
            在对话里新建
          </Button>
        }
      />
      {tasks.isPending ? (
        <Skeleton rows={4} />
      ) : tasks.isError ? (
        <Empty title="定时任务暂时取不到" description="请稍后刷新再试" />
      ) : (
        <Table<ScheduleTask>
          rowKey={(task) => task.id}
          columns={columns}
          rows={rows}
          minWidth={960}
          pageSize={false}
          empty={
            view === 'active' ? '没有进行中的定时任务。在对话里说什么时候做什么，就能建一个' : '这里没有任务'
          }
        />
      )}
    </AdminPage>
  );
}
