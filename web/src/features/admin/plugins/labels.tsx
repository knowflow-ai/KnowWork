/** 上传的插件在列表里的几种说法：适用于、用到的能力、试装结果、页面。管理页和使用端的插件页共用。 */
import {
  CAPABILITY_LABELS,
  OFFICIAL_CONFIG,
  PLUGIN_TARGETS,
  type PluginPageInfo,
  type PluginTarget,
  type PluginUpdate,
  type UploadStatus,
  type UploadedPlugin,
} from '../../../api/plugins';
import type { DescriptionItem } from '../../../ui/DescriptionList';

export function targetsText(targets: readonly PluginTarget[]): string {
  if (targets.length === PLUGIN_TARGETS.length) return '云端与本机对话';
  return PLUGIN_TARGETS.find((target) => target.value === targets[0])?.label ?? '—';
}

/** 静态扫描出的能力，一句话；没扫出来就说没有 */
export function capabilitiesText(capabilities: readonly string[]): string {
  if (capabilities.length === 0) return '没有发现读写文件、执行命令、联网这类用法';
  return capabilities.map((key) => CAPABILITY_LABELS[key] ?? key).join('、');
}

/** 详情里说清为什么不能给云端对话用、装上以后要知道什么；没有要说的就不列 */
export function placementFacts(plugin: {
  readonly cloudBlockers: readonly string[];
  readonly notes: readonly string[];
}): readonly DescriptionItem[] {
  return [
    ...(plugin.cloudBlockers.length > 0
      ? [{ key: 'placement', label: '不能给云端对话用', value: plugin.cloudBlockers.join('；') }]
      : []),
    ...(plugin.notes.length > 0 ? [{ key: 'notes', label: '注意', value: plugin.notes.join('；') }] : []),
  ];
}

export interface Trialed {
  readonly trialPassed?: boolean;
  readonly status: UploadStatus;
  readonly reason: string;
  readonly tools: readonly string[];
  /** 正在从 npm 取（还没开始试装） */
  readonly fetching?: boolean;
  /** 待生效的新版本：取包、试装通过了才换上 */
  readonly update?: PluginUpdate;
}

/** 还有在试装的：列表每隔一会儿刷新一次，直到出结果 */
export const anyChecking = (plugins: readonly Trialed[] | undefined) =>
  (plugins ?? []).some((plugin) => plugin.status === 'checking' || plugin.update?.status === 'checking');
export const CHECKING_REFRESH_MS = 2000;

/** 详情里空间插件的试装结果和新增的工具。没开试装时服务端不试装，只在桌面端跑（个人插件只给本机，调用方不给它算这一项） */
export function trialFacts(plugin: Trialed, cloudAvailable: boolean): readonly DescriptionItem[] {
  if (plugin.update?.retrial) {
    return [
      {
        key: 'trial',
        label: '试装',
        value:
          plugin.update.status === 'checking'
            ? '正在重新试装'
            : '补试装未通过，' + (plugin.update.reason || '没有给出原因'),
      },
    ];
  }
  if (!cloudAvailable && !plugin.trialPassed)
    return [{ key: 'trial', label: '试装', value: '没有在服务端试装：这个部署没有开启插件试装' }];
  if (plugin.status === 'checking') return [{ key: 'trial', label: '试装', value: '正在试装' }];
  if (plugin.status === 'failed')
    return [{ key: 'trial', label: '试装', value: `没通过：${plugin.reason || '没有给出原因'}` }];
  if (plugin.trialPassed === undefined)
    return [{ key: 'trial', label: '试装', value: '服务端未提供检查记录' }];
  if (plugin.trialPassed === false) return [{ key: 'trial', label: '试装', value: '当前版本没有通过记录' }];
  return [
    { key: 'trial', label: '试装', value: '通过' },
    {
      key: 'tools',
      label: '新增的工具',
      value:
        plugin.tools.length > 0
          ? plugin.tools.join('、')
          : '没有全局登记的工具（开对话时才登记的这里看不到）',
    },
  ];
}

const PLACE_TEXT = { page: '独立页面', pane: '对话右侧' } as const;

/** 有我们显示得出来的页面 */
export const hasPage = (plugin: { readonly page?: PluginPageInfo }) => (plugin.page?.places.length ?? 0) > 0;

/** 上架有页面的插件前要知道的：页面直接在我们的前端里运行，没有隔离 */
export const PAGE_WARNING =
  '它带页面：成员打开以后，页面里的代码能以这位成员的身份操作。请确认插件来源可信再上架。';

/** 详情里的页面：占哪些位置、能调后端的什么、会连哪些外部地址；有没有自己的设置页 */
export function pageFacts({
  page,
  capabilities = [],
}: {
  readonly page?: PluginPageInfo;
  readonly capabilities?: readonly string[];
}): readonly DescriptionItem[] {
  const settings: readonly DescriptionItem[] = capabilities.includes(OFFICIAL_CONFIG)
    ? [
        {
          key: 'settings',
          label: '设置',
          value: '有自己的设置，在桌面端点「…」里的「设置」；每个人在自己电脑上设，这里不能统一配',
        },
      ]
    : [];
  if (!page) return settings;
  const listed = (key: string, label: string, values: readonly string[]): readonly DescriptionItem[] =>
    values.length > 0 ? [{ key, label, value: values.join('、') }] : [];
  return [
    {
      key: 'page',
      label: '页面',
      value:
        page.places.map((place) => PLACE_TEXT[place]).join('、') ||
        '有页面代码，但没有放在这里显示得出的位置',
    },
    ...listed('pageMethods', '页面能调的操作', page.methods),
    ...listed('pageHosts', '页面代码里的外部地址', page.hosts),
    ...listed('pageIgnored', '这里不显示的位置', page.ignored),
    ...settings,
  ];
}

/** 当前版本是否能在网页端使用。已上架、固定到侧栏都不意味着包已通过试装。 */
export function webAvailability(p: UploadedPlugin, cloudAvailable: boolean): string {
  if (p.fetching) return '网页端待检查';
  if (p.status === 'checking' || (p.update?.retrial && p.update.status === 'checking')) return '网页端试装中';
  if (p.status === 'failed' || (p.update?.retrial && p.update.status === 'failed')) return '网页端试装未通过';
  if (!p.targets.includes('cloud') || p.cloudBlockers.length) return '仅限桌面端';
  if (!p.trialPassed && !cloudAvailable) return '网页端不可用，服务端试装已关闭';
  if (p.trialPassed === false) return '网页端不可用，当前版本尚未试装';
  if (p.trialPassed === undefined) return '网页端试装状态未知';
  if (p.mode === 'off') return '网页端未上架';
  if (p.mode === 'optional') return '网页端可用，成员需自行安装';
  return '网页端可用';
}

export function canRetryTrial(p: UploadedPlugin, cloudAvailable: boolean): boolean {
  return (
    cloudAvailable &&
    p.trialPassed === false &&
    p.hasArchive !== false &&
    !p.cloudBlockers.length &&
    !p.fetching &&
    p.status !== 'checking' &&
    (!p.update || (p.update.retrial === true && p.update.status === 'failed'))
  );
}

/** 检查新包期间旧版本仍可用。补试装针对同一个包，需要单独提示。 */
function webStatus(p: UploadedPlugin, cloudAvailable: boolean): string {
  if (p.fetching) return '待检查';
  const status = p.update?.retrial ? p.update.status : p.status;
  if (status === 'checking') return '检查中';
  if (status === 'failed') return '未通过';
  if (!p.targets.includes('cloud') || p.cloudBlockers.length) return '不支持';
  if (p.trialPassed) return '可用';
  if (!cloudAvailable) return '检查已关闭';
  return p.trialPassed === false ? '待检查' : '待确认';
}

/** 桌面端也能用已通过检查的服务端插件。当前版本仍在本机可用时，补试装不影响它。 */
export function pluginPlatforms(p: UploadedPlugin, cloudAvailable: boolean) {
  const web = webStatus(p, cloudAvailable);
  if (p.status !== 'ready' || p.fetching || web === '可用') return { web, desktop: web };
  return { web, desktop: p.targets.includes('device') ? '仅本机运行' : '不可用' };
}
