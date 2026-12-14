/**
 * 插件页（主菜单「插件」；原来在个人设置的「我的插件」）的数据：管理员给的（预置、空间插件）和自己装的个人插件，
 * 归成同一种卡片。哪些能开关、为什么不能，试装结果，有没有右侧界面、能不能从这里打开，都在这里算好。
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  listMyPlugins,
  listMyUploads,
  switchMyPlugin,
  switchMyUpload,
  type MyUpload,
} from '../../api/plugins';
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
import { PLUGIN_RUNTIME_BUILT } from '../plugin-ui/runtime';
import { pluginTitle } from '../plugin-ui/surface';

export type PluginSource = 'builtin' | 'workspace' | 'personal';

const SOURCE_TEXT: Record<PluginSource, string> = { builtin: '预置', workspace: '空间', personal: '我的' };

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
  /** 上传的插件，试装中或没通过时（卡片里单独一块写原因） */
  readonly trial?: MyUpload;
  /** 改过的新版本没通过试装的原因（原来那一版照常在用） */
  readonly updateFailed?: string;
  /** 能从插件页打开的右侧界面（开着、试装通过、云端能用） */
  readonly panel?: { readonly plugin: string; readonly ui: string; readonly title: string };
  /** 自己装的：已经提交给管理员 */
  readonly submitted: boolean;
  /** 自己装的：管理员退回了最近一次提交（卡片里写原因） */
  readonly rejected?: string;
  readonly toggle: (enabled: boolean) => Promise<unknown>;
  readonly view: PluginDetailView;
}

const join = (...parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(' · ');

function uiKind(upload: MyUpload): string {
  return upload.ui.length > 0 ? '有界面' : '只有工具';
}

function uploadStatus(upload: MyUpload): string {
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
  if (upload.locked) return join('管理员已开启', update);
  const submission = upload.submitted ? '已提交到空间' : upload.rejection ? '提交被退回' : undefined;
  return join(upload.enabled ? '已开启' : '没开', update, submission);
}

/** 能在云端对话里用（输入框 @ 里列）：同 openableInCloud，但不要求有界面（没界面的 @ 了这一问优先用它的工具） */
export function usableInCloud(upload: MyUpload, cloudAvailable: boolean): boolean {
  const usable = upload.enabled && !upload.blocked && upload.status === 'ready';
  return PLUGIN_RUNTIME_BUILT && usable && cloudAvailable && upload.targets.includes('cloud');
}

/**
 * 能在云端对话里打开它的界面：这次构建带了插件界面运行时（扩展提供，plugin-ui/runtime.ts）、开着、没被禁用、试装通过、
 * 适用于云端、部署开了试装（空间插件试装通过才进共享宿主；个人插件只给本机，不会适用于云端）。插件页的「打开」按这个算
 */
export function openableInCloud(upload: MyUpload, cloudAvailable: boolean): boolean {
  return usableInCloud(upload, cloudAvailable) && upload.ui.length > 0;
}

function uploadRow(upload: MyUpload, cloudAvailable: boolean, uiNetwork: boolean): PluginRow {
  const panel = upload.ui[0];
  const title = pluginTitle(upload);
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
    status: uploadStatus(upload),
    ...(upload.status !== 'ready' ? { trial: upload } : {}),
    ...(upload.update?.status === 'failed'
      ? {
          updateFailed: `新版本${upload.update.version ? ` v${upload.update.version}` : ''}没通过试装，还在用原来那一版：${upload.update.reason || '没有给出原因'}`,
        }
      : {}),
    ...(panel && openableInCloud(upload, cloudAvailable)
      ? { panel: { plugin: upload.id, ui: panel.id, title: panel.title || title } }
      : {}),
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
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: myBuiltinKey(workspaceId) }),
      client.invalidateQueries({ queryKey: myUploadsKey(workspaceId) }),
    ]);
  const rows: readonly PluginRow[] =
    builtin.data && uploads.data
      ? [
          ...builtin.data.map((p): PluginRow => ({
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
          })),
          ...uploads.data.plugins.map((p) =>
            uploadRow(p, uploads.data.cloudAvailable, uploads.data.uiNetwork),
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
