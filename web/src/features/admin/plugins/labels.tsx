/** 上传的插件在列表里的几种说法：适用于、用到的能力、试装结果、界面。管理页和「我的插件」共用。 */
import {
  CAPABILITY_LABELS,
  OFFICIAL_CONFIG,
  OFFICIAL_PAGE,
  PLUGIN_TARGETS,
  type PluginTarget,
  type PluginUpdate,
  type UploadStatus,
} from '../../../api/plugins';
import type { PluginUi } from '../../../api/pluginUis';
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
  if (!cloudAvailable)
    return [{ key: 'trial', label: '试装', value: '没有在服务端试装：这个部署没有开启插件试装' }];
  if (plugin.status === 'checking') return [{ key: 'trial', label: '试装', value: '正在试装' }];
  if (plugin.status === 'failed')
    return [{ key: 'trial', label: '试装', value: `没通过：${plugin.reason || '没有给出原因'}` }];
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

export interface WithUi {
  readonly capabilities: readonly string[];
  readonly ui: readonly PluginUi[];
  readonly appOnlyTools: readonly string[];
  readonly officialClient: boolean;
}

/**
 * 插件带的界面（方案 tech-design-user-plugins §5）：有哪些界面；只给界面用的操作；带了官方客户端界面的说清楚
 * 这里不显示（我们的页面按 MCP Apps 放插件界面，官方客户端的界面插件进不来）
 */
export function uiFacts(plugin: WithUi, uiNetwork = true): readonly DescriptionItem[] {
  const items: DescriptionItem[] = [];
  if (plugin.ui.length > 0)
    items.push({
      key: 'ui',
      label: '界面',
      value: `${plugin.ui.map((ui) => ui.title).join('、')}（右侧标签里打开，能全屏）`,
    });
  const connect = domainsOf(plugin.ui, 'connectDomains');
  if (connect.length > 0)
    items.push({ key: 'connect', label: '界面能连的地址', value: domainsText(connect) });
  const resources = domainsOf(plugin.ui, 'resourceDomains');
  if (resources.length > 0)
    items.push({ key: 'resources', label: '界面加载资源的地址', value: domainsText(resources) });
  if (!uiNetwork && connect.length + resources.length > 0)
    items.push({
      key: 'uiNetwork',
      label: '界面联网',
      value: '这个部署没有开放插件界面联网（KNOWWORK_PLUGIN_UI_NETWORK），上面的地址不生效',
    });
  if (plugin.appOnlyTools.length > 0)
    items.push({ key: 'appOnly', label: '只给界面用的操作', value: plugin.appOnlyTools.join('、') });
  if (plugin.officialClient)
    items.push({
      key: 'officialClient',
      label: '官方客户端界面',
      value: officialClientText(plugin.capabilities),
    });
  return items;
}

/** 带了官方客户端界面的插件，在我们这里能看到哪些 */
function officialClientText(capabilities: readonly string[]): string {
  const shown = [
    ...(capabilities.includes(OFFICIAL_PAGE) ? ['有自己的页面，点「打开」'] : []),
    ...(capabilities.includes(OFFICIAL_CONFIG)
      ? ['有自己的设置，点「我的设置」，每个人在自己电脑上设，这里不能统一配']
      : []),
  ];
  return shown.length > 0
    ? `在桌面端的插件页里：${shown.join('；')}。在官方客户端别处加的界面不显示`
    : '包里带了官方客户端的界面，这里不显示；插件的工具和技能照常可用';
}

/** 各个界面声明的地址合在一起（去重） */
function domainsOf(uis: readonly PluginUi[], field: 'connectDomains' | 'resourceDomains'): readonly string[] {
  return [...new Set(uis.flatMap((ui) => ui[field] ?? []))];
}

/** 写了 * 的说「任意地址」：管理员审批时一眼看出来 */
function domainsText(domains: readonly string[]): string {
  return domains.includes('*') ? '任意地址' : domains.join('、');
}
