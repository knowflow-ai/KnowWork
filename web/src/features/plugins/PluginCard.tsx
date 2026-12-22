/**
 * 插件页的一张卡片（ui/CapabilityCard）：右上角开关，只在自己能开关时放；管理员定了的（全员启用、禁用）左下角写
 * 「管理员已开启」带一把锁，原来是一个灰掉的开关，看着像关了（2026-12-12 设计稿）。名字点开详情（管理页同一个详情），
 * 试装中、没通过的在卡片里写结果。mine 时是「我的插件」页签：自己装的，多「修改」（扩展登记在 plugins.item.actions）、
 * 「…」里的提交到空间（已提交的是撤回提交）与删除；管理员退回的在卡片里写原因。右下角是直接用起来的按钮：有界面、有自己页面的
 * 「打开」，没有的「在对话里用」（同技能页）；这里用不了的不放（rows.ts 算）。看详情点名字，不另放「查看」。
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { DotsHorizontal, Lock } from '@openai/apps-sdk-ui/components/Icon';
import { Menu } from '@openai/apps-sdk-ui/components/Menu';
import { Switch } from '@openai/apps-sdk-ui/components/Switch';
import { createConversation } from '../../api/conversations';
import { readableError } from '../../api/http';
import { deleteMyPlugin, submitMyPlugin, withdrawMyPlugin } from '../../api/plugins';
import { listPluginUis } from '../../api/pluginUis';
import { slotItems } from '../../slots/registry';
import { CapabilityCard } from '../../ui/CapabilityCard';
import { confirm } from '../../ui/confirmStore';
import { toast } from '../../ui/toastStore';
import { PluginDetail } from '../admin/plugins/PluginDetail';
import { TrialNote } from '../admin/plugins/TrialNote';
import { CONVERSATIONS_KEY } from '../conversations/queries';
import { startPluginConversation } from './newConversation';
import { recentPluginConversation } from './recent';
import type { PluginRow, PluginUse } from './rows';

/** 最近打开过这个插件界面的那段对话，还在、还能用它才算 */
async function recentWith(plugin: string): Promise<string | undefined> {
  const recent = recentPluginConversation(plugin);
  if (!recent) return undefined;
  try {
    const uis = await listPluginUis(recent);
    return uis.plugins.some((item) => item.id === plugin) ? recent : undefined;
  } catch {
    // 那段对话删了或打不开：当没有，新开一段
    return undefined;
  }
}

/** 本机的界面、没界面的：进新对话（rows.ts 的 use）；要打开界面的先看最近那段对话，免得每点一次多一段空对话 */
function useStart() {
  const navigate = useNavigate();
  return useMutation({
    mutationFn: async (use: PluginUse) => {
      const target = use.state.openPlugin;
      const recent = target ? await recentWith(target.plugin) : undefined;
      return recent ? { to: `/chat/${recent}`, state: { openPlugin: target } } : use;
    },
    onSuccess: ({ to, state }) => navigate(to, { state }),
  });
}

/**
 * 从插件页打开一个右侧界面：最近在哪段对话里打开过它、那段对话还在还能用这个插件，就回到那里；不然建一段对话并预热
 * （宿主上先开好会话，界面第一次调操作不用等），标题用界面的名字。进去后对话页按路由状态 openPlugin 打开一次。
 */
async function conversationFor(
  panel: NonNullable<PluginRow['panel']>,
): Promise<{ id: string; created: boolean }> {
  const recent = await recentWith(panel.plugin);
  if (recent) return { id: recent, created: false };
  return { id: await startPluginConversation(() => createConversation(panel.title)), created: true };
}

function useOpenPanel() {
  const navigate = useNavigate();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (panel: NonNullable<PluginRow['panel']>) => ({
      ...(await conversationFor(panel)),
      panel,
    }),
    onSuccess: ({ id, created, panel }) => {
      if (created) void client.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      navigate(`/chat/${id}`, {
        // 新建的在云端；最近那段可能是本机的，不说死，会话页自己问
        state: {
          ...(created ? { source: 'server' } : {}),
          openPlugin: { plugin: panel.plugin, ui: panel.ui },
        },
      });
    },
    onError: (error) => toast.error(readableError(error, '没能打开这个插件，请稍后重试')),
  });
}

export function PluginCard({
  row,
  mine = false,
  onChanged,
}: {
  readonly row: PluginRow;
  readonly mine?: boolean;
  readonly onChanged: () => Promise<unknown>;
}) {
  const [viewing, setViewing] = useState(false);
  const start = useStart();
  const open = useOpenPanel();
  const toggle = useMutation({
    mutationFn: row.toggle,
    onSuccess: async (_, enabled) => {
      await onChanged();
      // 上传的插件发下一句前按新的插件集重开会话装上；预置的在会话开的时候装，只对新开的对话生效
      const when = row.source === 'builtin' ? '新开的对话生效' : '下一句话起生效';
      toast.success(enabled ? `已开启，${when}` : `已关闭，${when}`);
    },
    onError: (error) => toast.error(readableError(error, '没能保存，请稍后重试')),
  });
  const submit = useMutation({
    mutationFn: () => submitMyPlugin(row.id),
    onSuccess: async () => {
      await onChanged();
      toast.success('已提交。管理员通过后会变成空间插件，可以授权给别人');
    },
    onError: (error) => toast.error(readableError(error, '没能提交，请稍后重试')),
  });
  const withdraw = useMutation({
    mutationFn: () => withdrawMyPlugin(row.id),
    onSuccess: async () => {
      await onChanged();
      toast.success('已撤回提交');
    },
    onError: (error) => toast.error(readableError(error, '没能撤回，请稍后重试')),
  });
  const remove = useMutation({
    mutationFn: () => deleteMyPlugin(row.id),
    onSuccess: async () => {
      await onChanged();
      toast.success('已删除');
    },
    onError: (error) => toast.error(readableError(error, '没能删除，请稍后重试')),
  });
  const confirmRemove = async () => {
    const ok = await confirm({
      title: `删除「${row.title}」？`,
      description:
        '删除后对话里就用不了它，界面里存的数据也一起删掉。已经进了空间的那份不受影响。此操作不可撤销。',
      okText: '删除',
      danger: true,
    });
    if (ok) remove.mutate();
  };
  const switchControl = row.fixed ? undefined : (
    <Switch
      aria-label={`${row.enabled ? '关闭' : '开启'}「${row.title}」`}
      checked={row.enabled}
      disabled={toggle.isPending}
      onCheckedChange={(enabled) => toggle.mutate(enabled)}
    />
  );
  const openers = row.own ? slotItems('plugins.page').filter((item) => item.usable()) : [];
  // 有自己的页面、这里打得开的，「打开」就是那一页，不再放第二个
  const use = row.own?.page && openers.length > 0 ? undefined : row.use;
  const status = row.desktopOnly ? (
    <span title="它只能在桌面端的本机对话里用">{row.status}</span>
  ) : row.locked ? (
    <span className="kw-cap-card-lock" title={row.fixed}>
      <Lock aria-hidden />
      {row.status}
    </span>
  ) : (
    <span title={row.fixed}>{row.status}</span>
  );
  const extra = mine && row.source === 'personal' ? slotItems('plugins.item.actions') : [];
  return (
    <>
      <CapabilityCard
        title={row.title}
        meta={row.meta}
        description={row.description}
        corner={switchControl}
        note={row.trial ? <TrialNote plugin={row.trial} /> : (row.updateFailed ?? row.rejected)}
        status={status}
        onOpen={() => setViewing(true)}
        actions={
          <>
            {row.own
              ? openers.map(({ Component }, index) => (
                  <Component
                    key={`page-${index}`}
                    plugin={{ name: row.name, title: row.title, ...row.own! }}
                  />
                ))
              : null}
            {row.panel ? (
              <Button
                color="secondary"
                variant="outline"
                size="sm"
                loading={open.isPending}
                onClick={() => row.panel && open.mutate(row.panel)}
              >
                打开
              </Button>
            ) : use ? (
              <Button
                color="secondary"
                variant="outline"
                size="sm"
                aria-label={`${use.label}「${row.title}」`}
                loading={start.isPending}
                onClick={() => start.mutate(use)}
              >
                {use.label}
              </Button>
            ) : null}
            {extra.map(({ Component }, index) => (
              <Component key={index} plugin={{ id: row.id, name: row.name, title: row.title }} />
            ))}
            {mine && row.source === 'personal' ? (
              <Menu>
                <Menu.Trigger>
                  <Button
                    color="secondary"
                    variant="ghost"
                    size="sm"
                    uniform
                    aria-label={`「${row.title}」的更多操作`}
                  >
                    <DotsHorizontal />
                  </Button>
                </Menu.Trigger>
                <Menu.Content align="end" minWidth={160}>
                  {row.submitted ? (
                    <Menu.Item disabled={withdraw.isPending} onSelect={() => withdraw.mutate()}>
                      撤回提交
                    </Menu.Item>
                  ) : (
                    <Menu.Item disabled={submit.isPending} onSelect={() => submit.mutate()}>
                      提交到空间
                    </Menu.Item>
                  )}
                  <Menu.Item className="kw-menu-danger" onSelect={() => void confirmRemove()}>
                    删除
                  </Menu.Item>
                </Menu.Content>
              </Menu>
            ) : null}
          </>
        }
      />
      {viewing ? <PluginDetail view={row.view} onClose={() => setViewing(false)} /> : null}
    </>
  );
}
