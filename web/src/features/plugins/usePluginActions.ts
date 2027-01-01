/** 插件卡片上的动作：装、卸、启用，提交给空间、撤回，用起来（打开它的界面，或带着它进新对话） */
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { readableError } from '../../api/http';
import { deleteMyPlugin, submitMyPlugin, withdrawMyPlugin } from '../../api/plugins';
import { listConversationPlugins } from '../../api/pluginPages';
import { slotItems } from '../../slots/registry';
import { confirm } from '../../ui/confirmStore';
import { toast } from '../../ui/toastStore';
import { pluginInstaller } from './installer';
import { recentPluginConversation } from './recent';
import type { PluginRow, PluginUse } from './rows';

/** 最近打开过这个插件的那段对话，还在、还能用它才算 */
async function recentWith(plugin: string): Promise<string | undefined> {
  const recent = recentPluginConversation(plugin);
  if (!recent) return undefined;
  try {
    const plugins = await listConversationPlugins(recent);
    return plugins.some((item) => item.id === plugin) ? recent : undefined;
  } catch {
    // 那段对话删了或打不开：当没有，新开一段
    return undefined;
  }
}

/** 进新对话（rows.ts 的 use）；要在右边打开插件的先看最近那段对话，免得每点一次多一段空对话 */
function useStart() {
  const navigate = useNavigate();
  return useMutation({
    mutationFn: async (asked: PluginUse) => {
      const use = asked.settle ? await asked.settle() : asked;
      const target = use.state?.openPlugin;
      const recent = target ? await recentWith(target.plugin) : undefined;
      return recent ? { to: `/chat/${recent}`, state: { openPlugin: target } } : use;
    },
    onSuccess: ({ to, state }) => navigate(to, state ? { state } : undefined),
    onError: () => toast.error('插件页面未能加载，请刷新后重试'),
  });
}

/** 点「使用」会怎样：有整页的是一个地址，其余的执行 run（带着它进新对话） */
interface RowUse {
  readonly page?: string;
  readonly run: () => void;
  readonly pending: boolean;
}

/** 卡片上的「使用」和侧栏固定的插件同一套；actionOf 给的是空，就是这会儿在这里用不了 */
export function useRowUse() {
  const navigate = useNavigate();
  const start = useStart();
  const opener = slotItems('plugins.page').find((item) => item.usable());
  const actionOf = ({ use }: Pick<PluginRow, 'use'>): RowUse | undefined => {
    if (use === undefined) return undefined;
    if (use.state === undefined) return { page: use.to, run: () => void navigate(use.to), pending: false };
    return { run: () => start.mutate(use), pending: start.isPending };
  };
  return { actionOf, opener };
}

/** 装好以后什么时候能用。上传的插件发下一句前按新的插件集重开会话装上；预置的在会话开的时候装，只对新开的对话生效 */
function installedText(row: PluginRow): string {
  if (row.desktopOnly) return '已安装，请在桌面端使用';
  return row.source === 'builtin' ? '已安装，新开的对话里就能用' : '已安装，下一句话起就能用';
}

type Change = 'install' | 'enable' | 'uninstall' | 'submit' | 'withdraw' | 'pin' | 'unpin';

/** 改了它，这台电脑上装着什么会跟着变的 */
const REINSTALLS: ReadonlySet<Change> = new Set(['install', 'enable', 'uninstall']);

const DONE: Record<Change, (row: PluginRow) => string> = {
  install: installedText,
  enable: () => '已启用，下一句话起就能用',
  uninstall: () => '已卸载',
  submit: () => '已提交。管理员通过后会上架到市场',
  withdraw: () => '已撤回提交',
  pin: (row) => `已固定到「${row.pinParent}」下方`,
  unpin: () => '已从侧栏取消固定',
};

const FAILED: Record<Change, string> = {
  install: '没能安装，请稍后重试',
  enable: '没能启用，请稍后重试',
  uninstall: '没能卸载，请稍后重试',
  submit: '没能提交，请稍后重试',
  withdraw: '没能撤回，请稍后重试',
  pin: '没能固定，请稍后重试',
  unpin: '没能取消固定，请稍后重试',
};

function apply(change: Change, row: PluginRow): Promise<unknown> {
  if (change === 'submit') return submitMyPlugin(row.id);
  if (change === 'withdraw') return withdrawMyPlugin(row.id);
  if (change === 'pin' || change === 'unpin') return row.pin(change === 'pin');
  if (change === 'uninstall') return row.source === 'personal' ? deleteMyPlugin(row.id) : row.toggle(false);
  return row.toggle(true);
}

/** 改这个插件；装着什么变了的，让这台电脑马上跟着装、卸（桌面端） */
export function usePluginChange(row: PluginRow, onChanged: () => Promise<unknown>) {
  const change = useMutation({
    mutationFn: (kind: Change) => apply(kind, row),
    onSuccess: async (_, kind) => {
      await onChanged();
      // 没对上也不算没装成：它自己隔一会儿还会对
      if (REINSTALLS.has(kind))
        void pluginInstaller()
          ?.sync()
          .catch(() => undefined);
      toast.success(DONE[kind](row));
    },
    onError: (error, kind) => toast.error(readableError(error, FAILED[kind])),
  });
  const { mutate } = change;
  const uninstall = async () => {
    // 市场里的卸了随时能装回来；自己装的那份会删掉
    const ok =
      row.source !== 'personal' ||
      (await confirm({
        title: `卸载「${row.title}」？`,
        description:
          '卸载后对话里就用不了它，界面里存的数据也一起删掉。已经上架到市场的那份不受影响。此操作不可撤销。',
        okText: '卸载',
        danger: true,
      }));
    if (ok) mutate('uninstall');
  };
  const submit = async () => {
    const ok = await confirm({
      title: `提交「${row.title}」给管理员审核？`,
      description: '管理员可以查看插件内容。审核通过后，获得授权的成员可以在插件市场安装。',
      okText: '提交',
    });
    if (ok) mutate('submit');
  };
  return { pending: change.isPending, mutate, uninstall, submit };
}
