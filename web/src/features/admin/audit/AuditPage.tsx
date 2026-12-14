/**
 * 审计：谁在什么时候做了什么、结果如何。每条写成一句话（sentence.ts），按类别、时间段、操作者类型、结果筛，
 * 向下翻页，可按当前筛选导出 CSV。内部调用（同步、读取、取令牌）默认不列，选「内部调用」才看得到。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { SegmentedControl } from '@openai/apps-sdk-ui/components/SegmentedControl';
import { useInfiniteQuery } from '@tanstack/react-query';
import { listAllAuditLogs, listAuditLogs, type AuditEntry, type AuditFilter } from '../../../api/audit';
import { readableError, saveFile } from '../../../api/http';
import { memberLabel } from '../../../api/workspace';
import { formatDateTime } from '../../../utils/format';
import { AdminPage, Toolbar } from '../AdminPage';
import { useMembers } from '../queries';
import { FilterSelect } from '../../../ui/FilterSelect';
import { Skeleton } from '../../../ui/Skeleton';
import { StatusDot } from '../../../ui/StatusDot';
import { Table, type Column } from '../../../ui/Table';
import { toast } from '../../../ui/toastStore';
import { AuditDetail } from './AuditDetail';
import { auditCsv, MAX_EXPORT } from './exportCsv';
import {
  ACTOR_OPTIONS,
  actorTypeLabel,
  CATEGORY_OPTIONS,
  categoryLabel,
  RANGE_OPTIONS,
  RESULT_BADGE,
  RESULT_OPTIONS,
  type CategoryChoice,
} from './labels';
import { auditSentence } from './sentence';

type Range = (typeof RANGE_OPTIONS)[number]['value'];

export default function AuditPage() {
  const [filter, setFilter] = useState<AuditFilter>({ days: 7 });
  const [opened, setOpened] = useState<AuditEntry>();
  const [exporting, setExporting] = useState(false);
  const members = useMembers();
  const logs = useInfiniteQuery({
    queryKey: ['admin', 'audit', filter],
    queryFn: ({ pageParam }) => listAuditLogs(filter, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const rows = (logs.data?.pages ?? []).flatMap((p) => p.items);
  const person = (userId: string | null) => {
    const member = members.data?.find((m) => m.userId === userId);
    return member ? memberLabel(member) : (userId ?? '—');
  };
  // 智能体那一行，「谁」写智能体，下面一行写替谁做的
  const actorName = (entry: AuditEntry) =>
    entry.actorType === 'agent' ? `智能体（替 ${person(entry.actorId)}）` : person(entry.actorId);

  const exportCsv = async () => {
    setExporting(true);
    try {
      const all = await listAllAuditLogs(filter, MAX_EXPORT);
      saveFile(new Blob([auditCsv(all, actorName)], { type: 'text/csv;charset=utf-8' }), '审计日志.csv');
      if (all.length >= MAX_EXPORT) toast.info(`只导出了最近的 ${MAX_EXPORT} 条，缩小时间段可以导出更早的`);
    } catch (error) {
      toast.error(readableError(error, '没能导出审计日志，请稍后重试'));
    } finally {
      setExporting(false);
    }
  };

  const columns: readonly Column<AuditEntry>[] = [
    {
      key: 'time',
      title: '时间',
      width: 150,
      render: (e) => <span className="kw-num">{formatDateTime(e.occurredAt)}</span>,
    },
    {
      key: 'actor',
      title: '谁',
      width: 160,
      ellipsis: true,
      render: (e) => (
        <span className="kw-cell-stack">
          <span>{e.actorType === 'agent' ? '智能体' : person(e.actorId)}</span>
          <span className="kw-secondary">
            {e.actorType === 'agent' ? `替 ${person(e.actorId)}` : actorTypeLabel(e.actorType)}
          </span>
        </span>
      ),
    },
    { key: 'what', title: '做了什么', ellipsis: true, render: (e) => auditSentence(e) },
    {
      key: 'category',
      title: '类别',
      width: 110,
      render: (e) => <span className="kw-secondary">{categoryLabel(e.category)}</span>,
    },
    {
      key: 'result',
      title: '结果',
      width: 90,
      render: (e) => {
        const badge = RESULT_BADGE[e.result] ?? { status: 'default' as const, text: e.result };
        return <StatusDot tone={badge.status}>{badge.text}</StatusDot>;
      },
    },
    {
      key: 'more',
      title: '',
      width: 72,
      render: (e) => (
        <Button color="secondary" variant="ghost" size="sm" onClick={() => setOpened(e)}>
          详情
        </Button>
      ),
    },
  ];

  const category: CategoryChoice = filter.category ?? 'all';
  const range: Range = filter.days ? (String(filter.days) as Range) : 'all';

  return (
    <AdminPage
      title="审计"
      description="谁在什么时候做了什么，包括智能体替人调用的工具和批准的审批。日志保留 90 天。"
    >
      <Toolbar
        left={
          <SegmentedControl<CategoryChoice>
            aria-label="类别"
            value={category}
            onChange={(next) => setFilter((f) => ({ ...f, category: next === 'all' ? undefined : next }))}
          >
            {CATEGORY_OPTIONS.map((item) => (
              <SegmentedControl.Option key={item.value} value={item.value}>
                {item.label}
              </SegmentedControl.Option>
            ))}
          </SegmentedControl>
        }
        right={
          <Button color="secondary" variant="outline" loading={exporting} onClick={() => void exportCsv()}>
            导出 CSV
          </Button>
        }
      />
      <Toolbar
        left={
          <>
            <FilterSelect<Range>
              label="时间"
              width={150}
              options={RANGE_OPTIONS}
              value={range}
              onChange={(next) =>
                setFilter((f) => ({ ...f, days: next && next !== 'all' ? Number(next) : undefined }))
              }
            />
            <FilterSelect
              label="操作者类型"
              clearable
              width={140}
              options={ACTOR_OPTIONS}
              value={filter.actorType}
              onChange={(actorType) => setFilter((f) => ({ ...f, actorType }))}
            />
            <FilterSelect
              label="结果"
              clearable
              width={120}
              options={RESULT_OPTIONS}
              value={filter.result}
              onChange={(result) => setFilter((f) => ({ ...f, result }))}
            />
          </>
        }
      />
      {logs.isPending ? (
        <Skeleton rows={6} />
      ) : (
        <>
          <Table<AuditEntry>
            rowKey={(e) => e.id}
            columns={columns}
            rows={rows}
            minWidth={900}
            pageSize={false}
            empty={logs.isError ? '没能加载审计日志，请刷新重试' : '没有符合条件的记录'}
          />
          <div className="kw-admin-more">
            <span className="kw-secondary">已加载 {rows.length} 条</span>
            {logs.hasNextPage ? (
              <Button
                color="secondary"
                variant="outline"
                loading={logs.isFetchingNextPage}
                onClick={() => void logs.fetchNextPage()}
              >
                加载更多
              </Button>
            ) : null}
          </div>
        </>
      )}
      {opened ? (
        <AuditDetail entry={opened} actorName={actorName(opened)} onClose={() => setOpened(undefined)} />
      ) : null}
    </AdminPage>
  );
}
