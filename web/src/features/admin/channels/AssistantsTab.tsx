/**
 * 渠道页的「个人助理」（api/assistant.ts）：员工把自己的个人助理接进飞书（机器人跑在宿主上的官方 IM，只听主人的、用主人的权限）。
 * 管理员在这里决定允不允许员工接（默认关；关掉后不能新接，已经接了的照旧跑），看全空间谁接了、接的是哪个飞书应用、在不在线，
 * 能停用、检查配置、移除任何一个。人被移出空间时他的个人助理自动停用。
 */
import { Switch } from '@openai/apps-sdk-ui/components/Switch';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  checkAssistant,
  fetchWorkspaceAssistants,
  removeAssistant,
  setAssistantEnabled,
  setAssistantsAllowed,
  type AssistantBot,
} from '../../../api/assistant';
import { SettingList, SettingRow } from '../../../ui/SettingRow';
import { Skeleton } from '../../../ui/Skeleton';
import { StatusDot, type Tone } from '../../../ui/StatusDot';
import { Table, type Column } from '../../../ui/Table';
import { formatDateTime } from '../../../utils/format';
import { RowActions } from '../common';
import { KEYS, useMembers } from '../queries';
import { useAction } from '../useAction';
import { ReadinessDialog } from './Readiness';
import type { ReadinessCheck } from './readinessCheck';

const ASSISTANTS = [...KEYS.channels, 'assistants'] as const;

const adminCheck = (botId: string): ReadinessCheck => ({
  queryKey: [...ASSISTANTS, 'check', botId],
  check: () => checkAssistant(botId),
});

function status(bot: AssistantBot): { readonly tone: Tone; readonly label: string } {
  if (!bot.enabled) return { tone: 'default', label: '已停用' };
  // 填已有应用凭据接的，主人还没在飞书里发绑定码认领：谁的消息都不理
  if (!bot.bound) return { tone: 'default', label: '待绑定' };
  if (bot.state === 'running') return { tone: 'success', label: '在线' };
  if (bot.state === 'starting') return { tone: 'processing', label: '连接中' };
  if (bot.state === 'failed') return { tone: 'error', label: '出错' };
  return { tone: 'default', label: '没在运行' };
}

function StatusCell({ bot }: { readonly bot: AssistantBot }) {
  const { tone, label } = status(bot);
  return (
    <div className="kw-admin-status">
      <StatusDot tone={tone}>{label}</StatusDot>
      {bot.enabled && bot.state === 'failed' && bot.error ? (
        <span className="kw-secondary">{bot.error}</span>
      ) : null}
    </div>
  );
}

export function AssistantsTab() {
  // 连接中、出错时状态会变：每 10 秒刷新一次（同渠道列表）
  const assistants = useQuery({
    queryKey: ASSISTANTS,
    queryFn: fetchWorkspaceAssistants,
    refetchInterval: 10_000,
  });
  const members = useMembers();
  const [checking, setChecking] = useState<AssistantBot | null>(null);
  const allow = useAction((enabled: boolean) => setAssistantsAllowed(enabled), {
    invalidate: [ASSISTANTS],
    failure: '没能改，请稍后重试',
  });
  const toggle = useAction(
    ({ id, enabled }: { readonly id: string; readonly enabled: boolean }) => setAssistantEnabled(id, enabled),
    { invalidate: [ASSISTANTS], failure: '没能改，请稍后重试' },
  );
  const remove = useAction((id: string) => removeAssistant(id), {
    invalidate: [ASSISTANTS],
    success: '已移除',
    failure: '没能移除，请稍后重试',
  });
  const nameOf = (userId: string) => {
    const member = members.data?.find((m) => m.userId === userId);
    return member?.name || member?.email || userId;
  };
  const columns: readonly Column<AssistantBot>[] = [
    { key: 'owner', title: '成员', width: 140, ellipsis: true, render: (b) => nameOf(b.userId) },
    { key: 'label', title: '名称', width: 160, ellipsis: true, render: (b) => b.label },
    {
      key: 'app',
      title: '飞书应用',
      width: 180,
      ellipsis: true,
      render: (b) => <span className="kw-num">{b.appId}</span>,
    },
    { key: 'status', title: '状态', width: 220, render: (b) => <StatusCell bot={b} /> },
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
              confirm: `移除「${b.label}」？机器人会断开，飞书上的应用和成员网页上的对话都留着；要再用得成员重新接。`,
              onClick: () => void remove.run(b.id),
            },
          ]}
        />
      ),
    },
  ];
  return (
    <>
      <SettingList>
        <SettingRow
          title="允许员工把个人助理接进 IM"
          description="员工在个人设置里扫码，把自己的个人助理接进飞书。它只听主人的，用主人的权限，做过的事都在主人网页上的「个人助理（飞书）」对话里。关掉后不能新接，已经接了的照旧，要停的在下面逐个停。"
        >
          {(id) => (
            <Switch
              id={id}
              checked={assistants.data?.enabled ?? false}
              disabled={assistants.data === undefined || allow.pending}
              onCheckedChange={(on) => void allow.run(on)}
            />
          )}
        </SettingRow>
      </SettingList>
      {assistants.isPending ? (
        <Skeleton rows={3} />
      ) : (
        <Table<AssistantBot>
          rowKey={(b) => b.id}
          columns={columns}
          rows={assistants.data?.bots ?? []}
          minWidth={1000}
          empty={assistants.isError ? '没能加载个人助理，请刷新重试' : '还没有人接个人助理'}
        />
      )}
      {checking ? (
        <ReadinessDialog
          source={adminCheck(checking.id)}
          name={checking.label}
          onClose={() => setChecking(null)}
        />
      ) : null}
    </>
  );
}
