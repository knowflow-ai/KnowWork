/**
 * 个人设置的「个人助理」：把自己的个人助理接进飞书（api/assistant.ts，机器人跑在宿主上的官方 IM）。
 * 照 DSH 官方机器人页的交互：「接到飞书」→ 扫码创建新应用，或填已有应用的凭据（AssistantConnect.tsx）→ 建好后自动检查配置，
 * 列表看状态、启停、检查配置、移除；填凭据接的在飞书里发绑定码认领之前是「待绑定」，行里能重新生成绑定码。
 * 官方页面里能选的「谁能和它对话」「回复的智能体」这里固定：只听你的，回答落在网页上的「个人助理（飞书）」对话里，用你的权限。空间没开放时（管理员在渠道页打开）不能新接，标签页只在开放了或你已经接过时出现。
 * 使用端的状态只写文字不上色（界面规范 2.11）。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Plus } from '@openai/apps-sdk-ui/components/Icon';
import { removeMyAssistant, setMyAssistantEnabled, type AssistantBot } from '../../api/assistant';
import { Skeleton } from '../../ui/Skeleton';
import { Table, type Column } from '../../ui/Table';
import { formatDateTime } from '../../utils/format';
import { useMe } from '../auth/queries';
import { Toolbar } from '../admin/AdminPage';
import { RowActions } from '../admin/common';
import { ReadinessDialog } from '../admin/channels/Readiness';
import { useAction } from '../admin/useAction';
import { BindDialog, ConnectDialog } from './AssistantConnect';
import { MY_ASSISTANTS, myCheck, useMyAssistants } from './assistantQueries';

/** 使用端的运行状态（只写字） */
function assistantStatus(bot: AssistantBot): string {
  if (!bot.enabled) return '已停用';
  if (!bot.bound) return '待绑定：在飞书里私聊它发绑定码';
  if (bot.state === 'running') return '在线';
  if (bot.state === 'starting') return '连接中';
  if (bot.state === 'failed') return bot.error ? `连不上：${bot.error}` : '连不上';
  return '没在运行';
}

export function AssistantTab() {
  const me = useMe();
  const assistants = useMyAssistants();
  const [connecting, setConnecting] = useState(false);
  const [checking, setChecking] = useState<AssistantBot | null>(null);
  const [binding, setBinding] = useState<AssistantBot | null>(null);
  const toggle = useAction(
    ({ id, enabled }: { id: string; enabled: boolean }) => setMyAssistantEnabled(id, enabled),
    { invalidate: [MY_ASSISTANTS], failure: '没能改，请稍后重试' },
  );
  const remove = useAction((id: string) => removeMyAssistant(id), {
    invalidate: [MY_ASSISTANTS],
    success: '已移除',
    failure: '没能移除，请稍后重试',
  });
  const enabled = assistants.data?.enabled ?? false;
  const bots = assistants.data?.bots ?? [];
  const label = `${me.data?.name || '我'}的助理`;
  const columns: readonly Column<AssistantBot>[] = [
    { key: 'label', title: '名称', width: 180, ellipsis: true, render: (b) => b.label },
    { key: 'platform', title: '平台', width: 80, render: () => '飞书' },
    {
      key: 'app',
      title: '飞书应用',
      width: 180,
      ellipsis: true,
      render: (b) => <span className="kw-num">{b.appId}</span>,
    },
    { key: 'status', title: '状态', ellipsis: true, render: (b) => assistantStatus(b) },
    {
      key: 'created',
      title: '接入时间',
      width: 150,
      render: (b) => formatDateTime(new Date(b.createdAt).toISOString()),
    },
    {
      key: 'actions',
      title: '操作',
      width: 200,
      render: (b) => (
        <RowActions
          actions={[
            ...(b.bound ? [] : [{ key: 'bind', label: '绑定', onClick: () => setBinding(b) }]),
            {
              key: 'toggle',
              label: b.enabled ? '停用' : '启用',
              onClick: () => void toggle.run({ id: b.id, enabled: !b.enabled }),
            },
            { key: 'check', label: '检查配置', onClick: () => setChecking(b) },
            {
              key: 'remove',
              label: '移除',
              danger: true,
              confirm: `移除「${b.label}」？飞书上的应用会留着，网页上的对话也留着；要再用得重新接。`,
              onClick: () => void remove.run(b.id),
            },
          ]}
        />
      ),
    },
  ];
  return (
    <>
      <Toolbar
        left={
          <span className="kw-secondary">
            {enabled
              ? '把你自己的个人助理接进飞书，在私聊或群里吩咐它做事。它只听你的，用你的权限。'
              : '这个空间暂时不能新接个人助理，需要空间管理员在「管理后台 → 渠道 → 个人助理」里打开。'}
          </span>
        }
        right={
          <Button color="primary" disabled={!enabled} onClick={() => setConnecting(true)}>
            <Plus />
            接到飞书
          </Button>
        }
      />
      {assistants.isPending ? (
        <Skeleton rows={3} />
      ) : (
        <Table<AssistantBot>
          rowKey={(b) => b.id}
          columns={columns}
          rows={bots}
          minWidth={860}
          empty={assistants.isError ? '没能加载个人助理，请刷新重试' : '还没有接个人助理'}
        />
      )}
      {connecting ? <ConnectDialog label={label} bots={bots} onClose={() => setConnecting(false)} /> : null}
      {binding ? <BindDialog bot={binding} onClose={() => setBinding(null)} /> : null}
      {checking ? (
        <ReadinessDialog
          source={myCheck(checking.id)}
          name={checking.label}
          onClose={() => setChecking(null)}
        />
      ) : null}
    </>
  );
}
