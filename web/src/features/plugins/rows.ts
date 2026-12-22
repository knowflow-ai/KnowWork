/**
 * 插件页（主菜单「插件」；原来在个人设置的「我的插件」）的数据：管理员给的（预置、空间插件）和自己装的个人插件，
 * 归成同一种卡片。哪些能开关、为什么不能，试装结果，有没有右侧界面、能不能从这里打开，都在这里算好。
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  listMyPlugins,
  listMyUploads,
  OFFICIAL_CONFIG,
  OFFICIAL_PAGE,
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
  targetsText,
  trialFacts,
  uiFacts,
} from '../admin/plugins/labels';
import { builtinDetailView, uploadDetailView, type PluginDetailView } from '../admin/plugins/detailView';
import { myBuiltinKey, myUploadsKey } from '../admin/plugins/queries';
import type { NewChatState } from '../chat/ChatPage';
import { MENTION_OPTIONS_KEY, useMentionOptions } from '../chat/mentions/useMentionMenu';
import { PLUGIN_RUNTIME_BUILT } from '../plugin-ui/runtime';
import { pluginTitle } from '../plugin-ui/surface';

export type PluginSource = 'builtin' | 'workspace' | 'personal';

const SOURCE_TEXT: Record<PluginSource, string> = { builtin: '预置', workspace: '空间', personal: '我的' };

/** 卡片上直接用起来的按钮：进新对话，带着点名、命令，或要打开的界面 */
export interface PluginUse {
  /** 有界面的是「打开」；没界面的没有东西可打开，和技能页一样叫「在对话里用」 */
  readonly label: '打开' | '在对话里用';
  readonly to: string;
  readonly state: NewChatState;
}

export interface PluginRow {
  readonly id: string;
  /** 包名（预置的是目录里的键） */
  readonly name: string;
  readonly title: string;
  readonly source: PluginSource;
  /** 卡片名字下面那行：来源 · 界面 · 版本 */
  readonly meta: string;
  readonly description: string;
  readonly enabled: boolean;
  /** 开关不能动的原因；有就不放开关（2026-12-12 设计稿：灰掉的开关看着像关了），原因写在状态上、悬停看全 */
  readonly fixed?: string;
  /** 管理员定的（全员启用、禁用）：状态前面带一把锁 */
  readonly locked?: boolean;
  /** 卡片左下角的状态 */
  readonly status: string;
  /** 开着，但要到桌面端才能用（状态写的就是这个） */
  readonly desktopOnly?: boolean;
  /** 上传的插件，试装中或没通过时（卡片里单独一块写原因） */
  readonly trial?: MyUpload;
  /** 改过的新版本没通过试装的原因（原来那一版照常在用） */
  readonly updateFailed?: string;
  /** 能从插件页打开的右侧界面（开着、试装通过、云端能用） */
  readonly panel?: { readonly plugin: string; readonly ui: string; readonly title: string };
  /** 插件自带的页面、配置页，这会儿能用（开着、装得上、适用于本机）：桌面端给「打开」「我的设置」 */
  readonly own?: { readonly page: boolean; readonly config: boolean };
  /** 从卡片直接用（云端的界面走 panel）；这会儿在这里用不了的没有 */
  readonly use?: PluginUse;
  /** 自己装的：已经提交给管理员 */
  readonly submitted: boolean;
  /** 自己装的：管理员退回了最近一次提交（卡片里写原因） */
  readonly rejected?: string;
  readonly toggle: (enabled: boolean) => Promise<unknown>;
  readonly view: PluginDetailView;
}

const join = (...parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(' · ');

function uiKind(upload: MyUpload): string {
  if (upload.ui.length > 0) return '有界面';
  return upload.capabilities.includes(OFFICIAL_PAGE) ? '有自己的页面' : '只有工具';
}

const isOn = (upload: MyUpload) => upload.enabled && !upload.blocked && upload.status === 'ready';

/** 开着，但只能在本机对话里用，而这里（网页端）没有本机：状态写明去哪用，不放用不了的按钮 */
function onlyOnDesktop(upload: MyUpload, cloudAvailable: boolean, device: string | undefined): boolean {
  const inCloud = cloudAvailable && upload.targets.includes('cloud');
  return isOn(upload) && upload.targets.includes('device') && !inCloud && device === undefined;
}

function uploadStatus(upload: MyUpload, desktopOnly: boolean): string {
  if (upload.blocked) return '管理员已禁用';
  if (upload.status === 'checking') return '试装中…';
  if (upload.status === 'failed') return '没通过';
  // 改过的新版本还在试装或没通过：原来那一版照常在用
  const update =
    upload.update?.status === 'checking'
      ? '新版本试装中…'
      : upload.update?.status === 'failed'
        ? '新版本没通过'
        : undefined;
  if (upload.locked) return join(desktopOnly ? '在桌面端用' : '管理员已开启', update);
  const submission = upload.submitted ? '已提交到空间' : upload.rejection ? '提交被退回' : undefined;
  return join(desktopOnly ? '在桌面端用' : upload.enabled ? '已开启' : '没开', update, submission);
}

/** 能在云端对话里用（输入框 @ 里列）：同 openableInCloud，但不要求有界面（没界面的 @ 了这一问优先用它的工具） */
export function usableInCloud(upload: MyUpload, cloudAvailable: boolean): boolean {
  return PLUGIN_RUNTIME_BUILT && isOn(upload) && cloudAvailable && upload.targets.includes('cloud');
}

/**
 * 能在云端对话里打开它的界面：这次构建带了插件界面运行时（扩展提供，plugin-ui/runtime.ts）、开着、没被禁用、试装通过、
 * 适用于云端、部署开了试装（空间插件试装通过才进共享宿主；个人插件只给本机，不会适用于云端）。插件页的「打开」按这个算
 */
export function openableInCloud(upload: MyUpload, cloudAvailable: boolean): boolean {
  return usableInCloud(upload, cloudAvailable) && upload.ui.length > 0;
}

/** 插件自带的页面、配置页，这会儿能在桌面端打开的；都没有是 undefined */
function ownViews(upload: MyUpload): PluginRow['own'] {
  if (!isOn(upload) || !upload.targets.includes('device')) return undefined;
  const page = upload.capabilities.includes(OFFICIAL_PAGE);
  const config = upload.capabilities.includes(OFFICIAL_CONFIG);
  return page || config ? { page, config } : undefined;
}

/**
 * 上传的插件从卡片怎么用起来：能在云端用的进云端新对话点名（云端的界面走 panel，不在这里）；只能在本机用的进本机新对话，
 * 有界面的打开界面，没有的点名。device 是「本机」来源的编号，网页端没有
 */
function uploadUse(
  upload: MyUpload,
  cloudAvailable: boolean,
  device: string | undefined,
): PluginUse | undefined {
  const mention: NewChatState = { mentions: [{ type: 'plugin', id: upload.id, name: pluginTitle(upload) }] };
  const panel = upload.ui[0];
  if (usableInCloud(upload, cloudAvailable))
    return panel ? undefined : { label: '在对话里用', to: '/chat', state: mention };
  if (device === undefined || !isOn(upload) || !upload.targets.includes('device')) return undefined;
  const to = `/chat?place=${encodeURIComponent(device)}`;
  return panel && PLUGIN_RUNTIME_BUILT
    ? { label: '打开', to, state: { openPlugin: { plugin: upload.id, ui: panel.id } } }
    : { label: '在对话里用', to, state: mention };
}

/** 预置的：有命令的先填好命令（它靠命令启动，不能 @），其余能 @ 的点名；没开、一个工具都用不了的没有 */
function builtinUse(plugin: MyPlugin, mentionable: readonly MentionPreset[]): PluginUse | undefined {
  if (!plugin.enabled) return undefined;
  const command = plugin.commands[0];
  if (command) return { label: '在对话里用', to: '/chat', state: { text: `/${command.name} ` } };
  if (!mentionable.some((item) => item.id === plugin.key)) return undefined;
  const mentions: NewChatState['mentions'] = [{ type: 'plugin', id: plugin.key, name: plugin.name }];
  return { label: '在对话里用', to: '/chat', state: { mentions } };
}

function uploadRow(
  upload: MyUpload,
  cloudAvailable: boolean,
  uiNetwork: boolean,
  device: string | undefined,
): PluginRow {
  const panel = upload.ui[0];
  const title = pluginTitle(upload);
  const own = ownViews(upload);
  const use = uploadUse(upload, cloudAvailable, device);
  const desktopOnly = onlyOnDesktop(upload, cloudAvailable, device);
  return {
    id: upload.id,
    name: upload.name,
    title,
    source: upload.scope,
    meta: join(SOURCE_TEXT[upload.scope], uiKind(upload), upload.version ? `v${upload.version}` : undefined),
    description: upload.description,
    enabled: upload.enabled && !upload.blocked,
    // 试装中、没通过的不生效，开关先不让动
    fixed: upload.blocked
      ? '管理员已禁用'
      : upload.locked
        ? '管理员已设为默认启用'
        : upload.status !== 'ready'
          ? '试装通过以后才能开关'
          : undefined,
    ...(upload.blocked || upload.locked ? { locked: true } : {}),
    status: uploadStatus(upload, desktopOnly),
    ...(desktopOnly ? { desktopOnly } : {}),
    ...(upload.status !== 'ready' ? { trial: upload } : {}),
    ...(upload.update?.status === 'failed'
      ? {
          updateFailed: `新版本${upload.update.version ? ` v${upload.update.version}` : ''}没通过试装，还在用原来那一版：${upload.update.reason || '没有给出原因'}`,
        }
      : {}),
    ...(panel && openableInCloud(upload, cloudAvailable)
      ? { panel: { plugin: upload.id, ui: panel.id, title: panel.title || title } }
      : {}),
    ...(own ? { own } : {}),
    ...(use ? { use } : {}),
    submitted: upload.submitted,
    ...(upload.rejection && !upload.submitted
      ? { rejected: `管理员退回了提交：${upload.rejection}。改好以后可以再提交` }
      : {}),
    toggle: (enabled) => switchMyUpload(upload.id, enabled),
    view: uploadDetailView(
      upload,
      [
        {
          key: 'source',
          label: '来源',
          value:
            upload.scope === 'personal' ? '个人插件（你自己装的，只有你能用）' : '空间插件（管理员给你的）',
        },
        { key: 'targets', label: '适用于', value: targetsText(upload.targets) },
        { key: 'capabilities', label: '用到的能力', value: capabilitiesText(upload.capabilities) },
        // 个人插件只给本机对话用，不在服务端试装
        ...(upload.scope === 'personal' ? [] : trialFacts(upload, cloudAvailable)),
        ...uiFacts(upload, uiNetwork),
      ],
      false,
    ),
  };
}

/** 插件页两个页签共用：管理员给的和自己装的，自己刚传的还在试装时隔一会儿刷新 */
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
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: myBuiltinKey(workspaceId) }),
      client.invalidateQueries({ queryKey: myUploadsKey(workspaceId) }),
      // 开关了预置的，能 @ 的清单跟着变
      client.invalidateQueries({ queryKey: MENTION_OPTIONS_KEY }),
    ]);
  const rows: readonly PluginRow[] =
    builtin.data && uploads.data
      ? [
          ...builtin.data.map((p): PluginRow => {
            const use = builtinUse(p, options.plugins);
            return {
              id: p.key,
              name: p.key,
              title: p.name,
              source: 'builtin',
              meta: SOURCE_TEXT.builtin,
              description: p.description,
              enabled: p.enabled,
              ...(p.locked ? { fixed: '管理员已为全员启用', locked: true } : {}),
              status: p.locked ? '管理员已开启' : p.enabled ? '已开启' : '没开',
              submitted: false,
              toggle: (enabled) => switchMyPlugin(p.key, enabled),
              view: builtinDetailView(p, [
                {
                  key: 'state',
                  label: '启用',
                  value: p.locked ? '管理员已为全员启用' : '可选，自己决定开不开',
                },
              ]),
              ...(use ? { use } : {}),
            };
          }),
          ...uploads.data.plugins.map((p) =>
            uploadRow(p, uploads.data.cloudAvailable, uploads.data.uiNetwork, device),
          ),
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
