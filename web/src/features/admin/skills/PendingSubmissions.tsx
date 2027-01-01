/**
 * 「待审核」：成员提交上来的自己的技能，先提交的在前。点名字打开抽屉看正文与改动；行上直接「通过并上架」或「退回」。
 * 扩展登记的、带类型名的技能写给人看的名字，名字后面标类型。
 */
import { useMemo, useState } from 'react';
import { submissionTitle, type SkillSubmission } from '../../../api/skills';
import { readableError } from '../../../api/http';
import { formatDateTime } from '../../../utils/format';
import { Skeleton } from '../../../ui/Skeleton';
import { Table, type Column } from '../../../ui/Table';
import { CapabilityCell } from '../../capabilities/CapabilityCell';
import { skillMark } from '../../skills/marks';
import { versionText } from '../../skills/model';
import { RowActions } from '../common';
import { useMembers } from '../queries';
import { usePendingSubmissions, useSubmission } from './queries';
import { ApproveDialog, RejectDialog } from './ReviewDialogs';
import { ReviewSheet } from './ReviewSheet';

interface Deciding {
  readonly id: string;
  readonly kind: 'review' | 'approve' | 'reject';
}

/** 不打开抽屉、直接在行上决定：是新建还是更新要先取到详情才知道 */
function Decide({ id, kind, onDone }: Deciding & { readonly onDone: () => void }) {
  const detail = useSubmission(id);
  if (!detail.data) return null;
  return kind === 'approve' ? (
    <ApproveDialog detail={detail.data} onDone={onDone} />
  ) : (
    <RejectDialog detail={detail.data} onDone={onDone} />
  );
}

export function PendingSubmissions() {
  const [deciding, setDeciding] = useState<Deciding>();
  const pending = usePendingSubmissions();
  const members = useMembers();
  const columns = useMemo((): readonly Column<SkillSubmission>[] => {
    const nameOf = (userId: string) => {
      const member = members.data?.find((m) => m.userId === userId);
      return member?.name || member?.email || userId;
    };
    return [
      {
        key: 'name',
        title: '技能',
        render: (row) => (
          <CapabilityCell
            title={submissionTitle(row)}
            mark={skillMark(row.name, false).icon}
            facts={[row.kindLabel, versionText(row.version)]}
            description={row.manifest?.description ?? ''}
            onOpen={() => setDeciding({ id: row.id, kind: 'review' })}
          />
        ),
      },
      { key: 'by', title: '提交人', width: 120, ellipsis: true, render: (row) => nameOf(row.submittedBy) },
      { key: 'note', title: '提交说明', width: 220, ellipsis: true, render: (row) => row.note || '-' },
      {
        key: 'at',
        title: '提交时间',
        width: 170,
        render: (row) => <span className="kw-num">{formatDateTime(row.createdAt)}</span>,
      },
      {
        key: 'actions',
        title: '操作',
        width: 190,
        render: (row) => (
          <RowActions
            actions={[
              {
                key: 'approve',
                label: '通过并上架',
                onClick: () => setDeciding({ id: row.id, kind: 'approve' }),
              },
              { key: 'reject', label: '退回', onClick: () => setDeciding({ id: row.id, kind: 'reject' }) },
            ]}
          />
        ),
      },
    ];
  }, [members.data]);
  const close = () => setDeciding(undefined);
  return (
    <>
      {pending.isPending ? (
        <Skeleton rows={4} />
      ) : (
        <Table<SkillSubmission>
          rowKey={(row) => row.id}
          columns={columns}
          rows={pending.data ?? []}
          minWidth={1000}
          loading={pending.isFetching}
          empty={
            pending.isError
              ? readableError(pending.error, '待审核的技能没有加载出来')
              : '没有待审核的技能。成员在「技能 → 我的技能」里把自己的技能提交给空间后，会出现在这里'
          }
        />
      )}
      <ReviewSheet submissionId={deciding?.kind === 'review' ? deciding.id : undefined} onClose={close} />
      {deciding && deciding.kind !== 'review' ? <Decide {...deciding} onDone={close} /> : null}
    </>
  );
}
