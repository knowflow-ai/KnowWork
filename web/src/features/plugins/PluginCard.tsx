/**
 * 「已安装」里的一张卡片：右下角的按钮一律叫「使用」（同技能页）：有界面的打开它，没有的进新对话带上它；自己
 * 停用了的是「启用」；这里用不了的不放（rows.ts 算）。「…」里是固定到侧栏、设置、卸载，自己装的还有修改、提交给空间；一样都没有就不放。
 * 管理员定了的左下角写明、带一把锁。点名字看详情，不另放「查看」。
 */
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Lock } from '@openai/apps-sdk-ui/components/Icon';
import type { PluginInstaller } from '../../slots/registry';
import { CapabilityCard } from '../../ui/CapabilityCard';
import { PluginDetail } from '../admin/plugins/PluginDetail';
import { RowActions, type RowAction } from '../admin/common';
import { TrialNote } from '../admin/plugins/TrialNote';
import type { PluginRow } from './rows';
import { usePluginChange, useRowUse } from './usePluginActions';

function PrimaryAction({
  row,
  use,
  change,
}: {
  readonly row: PluginRow;
  readonly use: ReturnType<ReturnType<typeof useRowUse>['actionOf']>;
  readonly change: ReturnType<typeof usePluginChange>;
}) {
  const button = (label: string, onClick: () => void, loading: boolean) => (
    <Button
      color="secondary"
      variant="outline"
      size="sm"
      aria-label={`${label}「${row.title}」`}
      loading={loading}
      onClick={onClick}
    >
      {label}
    </Button>
  );
  if (row.stopped) return button('启用', () => change.mutate('enable'), change.pending);
  return use ? button('使用', use.run, use.pending) : null;
}

export function PluginCard({
  row,
  installer,
  onChanged,
}: {
  readonly row: PluginRow;
  /** 能在这台电脑上装、空间也许自己装时才有：放「修改」 */
  readonly installer?: PluginInstaller;
  readonly onChanged: () => Promise<unknown>;
}) {
  const [viewing, setViewing] = useState(false);
  const navigate = useNavigate();
  const change = usePluginChange(row, onChanged);
  const { actionOf, opener } = useRowUse();
  const use = actionOf(row);
  const own = row.source === 'personal';
  const edit = installer?.edit(row.title);
  const actions: readonly RowAction[] = [
    // 这里用不了的固定了侧栏也不列，只留取消
    ...(row.pinned || use
      ? [
          {
            key: 'pin',
            label: row.pinned ? '取消固定' : '固定到侧栏',
            onClick: () => change.mutate(row.pinned ? 'unpin' : 'pin'),
          },
        ]
      : []),
    ...(row.hasSettings && opener
      ? [
          {
            key: 'settings',
            label: '设置',
            onClick: () => void navigate(opener.to(row.name, row.title)),
          },
        ]
      : []),
    ...(own && edit && !row.trial
      ? [{ key: 'edit', label: '修改', onClick: () => void navigate(edit.to, { state: edit.state }) }]
      : []),
    ...(own && row.submitted
      ? [{ key: 'withdraw', label: '撤回提交', onClick: () => change.mutate('withdraw') }]
      : []),
    ...(own && !row.submitted && !row.trial
      ? [{ key: 'submit', label: '提交给空间', onClick: () => void change.submit() }]
      : []),
    { key: 'uninstall', label: '卸载', danger: true, onClick: () => void change.uninstall() },
  ].map((action) => ({ ...action, disabled: change.pending }));
  return (
    <>
      <CapabilityCard
        title={row.title}
        meta={row.meta}
        description={row.description}
        note={row.trial ? <TrialNote plugin={row.trial} /> : (row.updateFailed ?? row.rejected)}
        status={
          row.locked ? (
            <span className="kw-cap-card-lock">
              <Lock aria-hidden />
              {row.status}
            </span>
          ) : (
            row.status
          )
        }
        onOpen={() => setViewing(true)}
        actions={
          <>
            <PrimaryAction row={row} use={use} change={change} />
            {actions.length > 0 ? (
              <RowActions menu actions={actions} label={`「${row.title}」的更多操作`} />
            ) : null}
          </>
        }
      />
      {viewing ? <PluginDetail view={row.view} onClose={() => setViewing(false)} /> : null}
    </>
  );
}
