/**
 * 插件页（主菜单「插件」）的数据：预置的、空间插件、自己装的个人插件归成同一种卡片。在不在市场里、装了没有、状态怎么写、
 * 从卡片能怎么用（打开它的界面、进新对话带上它、设置），都在这里算好；这里用不了的不给。
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  listMyPlugins,
  listMyUploads,
  pinMyPlugin,
  pinMyUpload,
  OFFICIAL_CONFIG,
  switchMyPlugin,
  switchMyUpload,
  type MyPlugin,
  type MyUpload,
} from '../../api/plugins';
import type { MentionPreset } from '../../api/mentions';
import { slotItems } from '../../slots/registry';
import { currentWorkspaceId } from '../../stores/workspace';
import {
  anyChecking,
  capabilitiesText,
  CHECKING_REFRESH_MS,
  pageFacts,
  targetsText,
  trialFacts,
  type Trialed,
} from '../admin/plugins/labels';
import { builtinDetailView, uploadDetailView, type PluginDetailView } from '../admin/plugins/detailView';
import { myBuiltinKey, myUploadsKey } from '../admin/plugins/queries';
import type { NewChatState } from '../chat/ChatPage';
import { MENTION_OPTIONS_KEY, useMentionOptions } from '../chat/mentions/useMentionMenu';
import { pluginPagesKey } from '../plugin-pages/usePluginPagesSync';
import { pluginPath, usePluginPages, loadedViews, type PluginViews } from '../plugin-pages/store';
import { pluginTitle } from './title';

export type PluginSource = 'builtin' | 'workspace' | 'personal';

const SOURCE_TEXT: Record<PluginSource, string> = {
  // 员工只要分清「空间给的」和「自己装的」；预置是来源，只在管理后台写
  builtin: '空间提供',
  workspace: '空间提供',
  personal: '自己装的',
};

/** 卡片上直接用起来的按钮：去它的整页，或进新对话，带着点名、命令、要在右边打开的插件 */
export interface PluginUse {
  readonly to: string;
  /** 进新对话的才有 */
  readonly state?: NewChatState;
  /** 它有界面、页面代码还没加载完：点的时候等加载好，再按登记了什么决定去哪 */
  readonly settle?: () => Promise<PluginUse>;
}

export interface PluginRow {
  readonly id: string;
  /** 包名（预置的是目录里的键） */
  readonly name: string;
  readonly title: string;
  readonly source: PluginSource;
  /** 卡片名字下面那行：来源 · 版本 */
  readonly meta: string;
  readonly description: string;
  /** 市场里按它筛；没填为空 */
  readonly category: string;
  /** 在市场里：管理员上架了、能装的（自己装的不在） */
  readonly market: boolean;
  /** 在「已安装」里：默认安装的、从市场装了的、自己装的（停用、装不上的也在，要能卸） */
  readonly installed: boolean;
  /** 开着、管理员没禁用 */
  readonly enabled: boolean;
  /** 管理员禁用了：状态前面带一把锁 */
  readonly locked?: boolean;
  /** 自己装的、自己停用了：卡片上放「启用」 */
  readonly stopped?: boolean;
  /** 「已安装」卡片左下角的状态；没有要说的为空 */
  readonly status: string;
  /** 只能在桌面端的本机对话里用，而这里是网页端 */
  readonly desktopOnly?: boolean;
  /** 上传的插件，试装中或没通过时（卡片里单独一块写原因） */
  readonly trial?: Trialed;
  /** 自己装的，正在从 npm 下载（新装或升级） */
  readonly fetching?: boolean;
  /** 改过的新版本没通过试装的原因（原来那一版照常在用） */
  readonly updateFailed?: string;
  /** 有自己的设置页，这会儿能用（开着、装得上、适用于本机）：桌面端给「…」里的「设置」 */
  readonly hasSettings?: boolean;
  /** 从卡片直接用；这会儿在这里用不了的没有 */
  readonly use?: PluginUse;
  /** 自己装的：已经提交给管理员 */
  readonly submitted: boolean;
  /** 在我的侧栏里（管理员给所有人固定的，或自己固定的） */
  readonly pinned: boolean;
  /** 管理员给所有人固定的：排在侧栏前面，自己也能取消 */
  readonly pinnedForAll: boolean;
  /** 自己装的：管理员退回了最近一次提交（卡片里写原因） */
  readonly rejected?: string;
  readonly toggle: (enabled: boolean) => Promise<unknown>;
  readonly pin: (pinned: boolean) => Promise<unknown>;
  readonly view: PluginDetailView;
}

const join = (...parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(' · ');

const isOn = (upload: MyUpload) => upload.enabled && !upload.blocked && upload.status === 'ready';

/** 只能在本机对话里用，而这里（网页端）没有本机：写明去哪用，不放用不了的按钮 */
const onlyOnDesktop = (inCloud: boolean, device: string | undefined) => !inCloud && device === undefined;

/** 「已安装」里自己要知道的：改过的新版本还在试装或没通过（原来那一版照常在用）、提交到哪一步 */
function progressOf(upload: MyUpload): string | undefined {
  if (upload.update?.status === 'checking')
    return upload.scope === 'personal' ? '正在下载新版本…' : '新版本试装中…';
  if (upload.update?.status === 'failed') return '新版本没通过';
  if (upload.submitted) return '已提交，等管理员审核';
  return upload.rejection ? '提交被退回' : undefined;
}

function uploadStatus(upload: MyUpload, desktopOnly: boolean): string {
  if (upload.blocked) return '管理员已禁用';
  if (upload.status === 'checking') return upload.scope === 'personal' ? '正在下载…' : '试装中…';
  if (upload.status === 'failed') return '没通过';
  return join(
    upload.scope === 'personal' && !upload.enabled ? '已停用' : undefined,
    desktopOnly ? '在桌面端用' : undefined,
    progressOf(upload),
  );
}

/**
 * 能在云端对话里用：开着、没被禁用、试装通过、适用于云端、部署开了试装（空间插件试装通过才进共享宿主；个人插件只给本机，
 * 不会适用于云端）
 */
export function usableInCloud(upload: MyUpload, cloudAvailable: boolean): boolean {
  return isOn(upload) && cloudAvailable && upload.targets.includes('cloud');
}

/** 有没有设置页，这会儿能在桌面端打开的。自己装的都有：更新在那里 */
const hasSettings = (upload: MyUpload) =>
  isOn(upload) &&
  upload.targets.includes('device') &&
  (upload.scope === 'personal' || upload.capabilities.includes(OFFICIAL_CONFIG));

/**
 * 上传的插件从卡片怎么用起来：有整页的去那一页；只有右侧标签的进新对话、在右边打开；没有界面的进新对话点名。
 * 只能在本机用的进本机新对话，device 是「本机」来源的编号，网页端没有
 */
function uploadUse(
  upload: MyUpload,
  cloudAvailable: boolean,
  device: string | undefined,
  view: PluginViews | undefined,
): PluginUse | undefined {
  const cloud = usableInCloud(upload, cloudAvailable);
  if (!cloud && (device === undefined || !isOn(upload) || !upload.targets.includes('device')))
    return undefined;
  if (view?.page) return { to: pluginPath(view.page) };
  const to = cloud || device === undefined ? '/chat' : `/chat?place=${encodeURIComponent(device)}`;
  if (view?.pane) return { to, state: { openPlugin: { plugin: upload.id } } };
  const named: PluginUse = {
    to,
    state: { mentions: [{ type: 'plugin', id: upload.id, name: pluginTitle(upload) }] },
  };
  if (view !== undefined || !upload.page?.places.length) return named;
  const settle = async () => {
    const loaded = await loadedViews(upload.id);
    return (loaded && uploadUse(upload, cloudAvailable, device, loaded)) ?? named;
  };
  return { ...named, settle };
}

/** 预置的：有命令的先填好命令（它靠命令启动，不能 @），其余能 @ 的点名；没开、一个工具都用不了的没有 */
function builtinUse(
  plugin: MyPlugin,
  mentionable: readonly MentionPreset[],
  device: string | undefined,
): PluginUse | undefined {
  const local = !plugin.targets.includes('cloud');
  if (!plugin.enabled || (local && device === undefined)) return undefined;
  const command = plugin.commands[0];
  if (command) return { to: '/chat', state: { text: `/${command.name} ` } };
  if (!mentionable.some((item) => item.id === plugin.key)) return undefined;
  const mentions: NewChatState['mentions'] = [{ type: 'plugin', id: plugin.key, name: plugin.name }];
  // 只适用于本机的进本机新对话
  const to = local && device !== undefined ? `/chat?place=${encodeURIComponent(device)}` : '/chat';
  return { to, state: { mentions } };
}

function uploadRow(
  upload: MyUpload,
  cloudAvailable: boolean,
  device: string | undefined,
  view: PluginViews | undefined,
): PluginRow {
  const title = pluginTitle(upload);
  const use = uploadUse(upload, cloudAvailable, device, view);
  const desktopOnly = onlyOnDesktop(cloudAvailable && upload.targets.includes('cloud'), device);
  const personal = upload.scope === 'personal';
  return {
    id: upload.id,
    name: upload.name,
    title,
    source: upload.scope,
    meta: join(SOURCE_TEXT[upload.scope], upload.version),
    description: upload.description,
    category: upload.category,
    // 试装没通过的装上也用不了，不列进市场
    market: !personal && upload.status === 'ready',
    installed: personal || upload.enabled,
    enabled: upload.enabled && !upload.blocked,
    ...(upload.blocked ? { locked: true } : {}),
    ...(personal && (upload.status === 'checking' || upload.update?.status === 'checking')
      ? { fetching: true }
      : {}),
    ...(personal && upload.status === 'ready' && !upload.enabled && !upload.blocked ? { stopped: true } : {}),
    status: uploadStatus(upload, desktopOnly),
    ...(desktopOnly ? { desktopOnly } : {}),
    // 自己装的不试装：还没好就是在从 npm 下载
    ...(upload.status !== 'ready'
      ? { trial: { ...upload, fetching: personal && upload.status === 'checking' } }
      : {}),
    ...(upload.update?.status === 'failed'
      ? {
          updateFailed: `新版本${upload.update.version ? ` ${upload.update.version} ` : ''}没通过检查，还在用原来那一版：${upload.update.reason || '没有给出原因'}`,
        }
      : {}),
    ...(hasSettings(upload) ? { hasSettings: true } : {}),
    ...(use ? { use } : {}),
    submitted: upload.submitted,
    pinned: upload.pinned,
    pinnedForAll: upload.pinnedForAll,
    ...(upload.rejection && !upload.submitted
      ? { rejected: `管理员退回了提交：${upload.rejection}。改好以后可以再提交` }
      : {}),
    toggle: (enabled) => switchMyUpload(upload.id, enabled),
    pin: (pinned) => pinMyUpload(upload.id, pinned),
    view: uploadDetailView(
      upload,
      [
        {
          key: 'source',
          label: '来源',
          value: upload.scope === 'personal' ? '你自己装的，只有你能用' : '空间提供（管理员上架的）',
        },
        { key: 'targets', label: '适用于', value: targetsText(upload.targets) },
        { key: 'capabilities', label: '用到的能力', value: capabilitiesText(upload.capabilities) },
        // 个人插件只给本机对话用，不在服务端试装
        ...(upload.scope === 'personal' ? [] : trialFacts(upload, cloudAvailable)),
        ...pageFacts(upload),
      ],
      false,
    ),
  };
}

/** 插件页两个页签共用；还有在下载、试装的，隔一会儿刷新 */
export function usePluginRows() {
  const client = useQueryClient();
  const workspaceId = currentWorkspaceId();
  const builtin = useQuery({ queryKey: myBuiltinKey(workspaceId), queryFn: listMyPlugins });
  const uploads = useQuery({
    queryKey: myUploadsKey(workspaceId),
    queryFn: listMyUploads,
    refetchInterval: (query) => (anyChecking(query.state.data?.plugins) ? CHECKING_REFRESH_MS : false),
  });
  // 能 @ 的预置插件（工具此刻用得了的）和输入框 @ 菜单是同一份
  const { options } = useMentionOptions();
  const device = slotItems('chat.sources').find((source) => !source.server)?.id;
  const views = usePluginPages((pages) => pages.views);
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: myBuiltinKey(workspaceId) }),
      client.invalidateQueries({ queryKey: myUploadsKey(workspaceId) }),
      // 开关了预置的，能 @ 的清单跟着变
      client.invalidateQueries({ queryKey: MENTION_OPTIONS_KEY }),
      // 左栏里插件的页面
      client.invalidateQueries({ queryKey: pluginPagesKey() }),
    ]);
  const rows: readonly PluginRow[] =
    builtin.data && uploads.data
      ? [
          ...builtin.data.map((p): PluginRow => {
            const use = builtinUse(p, options.plugins, device);
            const desktopOnly = onlyOnDesktop(p.targets.includes('cloud'), device);
            return {
              id: p.key,
              name: p.key,
              title: p.name,
              source: 'builtin',
              meta: SOURCE_TEXT.builtin,
              description: p.description,
              category: p.category,
              market: true,
              installed: p.enabled,
              enabled: p.enabled,
              status: desktopOnly ? '在桌面端用' : '',
              ...(desktopOnly ? { desktopOnly } : {}),
              ...(p.enabled && p.ownSettings ? { hasSettings: true } : {}),
              submitted: false,
              pinned: p.pinned,
              pinnedForAll: p.pinnedForAll,
              toggle: (enabled) => switchMyPlugin(p.key, enabled),
              pin: (pinned) => pinMyPlugin(p.key, pinned),
              view: builtinDetailView(p, [
                { key: 'targets', label: '适用于', value: targetsText(p.targets) },
              ]),
              ...(use ? { use } : {}),
            };
          }),
          ...uploads.data.plugins.map((p) => uploadRow(p, uploads.data.cloudAvailable, device, views[p.id])),
        ]
      : [];
  return {
    pending: builtin.isPending || uploads.isPending,
    error: builtin.error ?? uploads.error,
    rows,
    uploads: uploads.data,
    refresh,
  };
}

/** 按关键词筛（名字、包名、说明） */
export function matches(row: PluginRow, keyword: string): boolean {
  const key = keyword.trim().toLowerCase();
  if (!key) return true;
  return [row.title, row.name, row.description].some((text) => text.toLowerCase().includes(key));
}
