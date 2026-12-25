/**
 * 插件（server/src/knowwork_server/plugins/api.py）：DSH 宿主里的官方能力，按空间、按人开关。
 * 管理员给每个插件定档：关闭、全员启用、可选（成员自己决定开不开）；成员在可选的里面自己开关。
 * 改完以后新开的对话和下一次恢复的对话生效。
 */
import { parseCommands, type ConversationCommand } from './conversations';
import { request } from './http';
import { parsePluginUi, type PluginUi } from './pluginUis';
import { bool, isRecord, listOf as parseList, str, strings } from './parse';
import { workspacePath, type Action } from './workspace';

export type PluginMode = 'off' | 'on' | 'optional';

export const PLUGIN_MODES: readonly { readonly value: PluginMode; readonly label: string }[] = [
  { value: 'off', label: '关闭' },
  { value: 'on', label: '全员启用' },
  { value: 'optional', label: '可选' },
];

/**
 * 插件详情里组件清单的一行（照 DSH 官方插件页）：插件包里装的一个插件。预置的是它用到的官方包，标题和说明照抄官方的
 * 中文；上传的是包里配置补丁插入的那几行，包本身用作者写的标题和说明，别的只有模块名。
 */
export interface PluginComponent {
  readonly module: string;
  readonly title: string;
  readonly description: string;
}

function componentsOf(value: unknown): readonly PluginComponent[] {
  return parseList(value, (item) => {
    if (!isRecord(item)) return undefined;
    const module = str(item.module);
    return module
      ? { module, title: str(item.title) || module, description: str(item.description) ?? '' }
      : undefined;
  });
}

/** 管理员看到的一行 */
export interface WorkspacePlugin {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly mode: PluginMode;
  /** 插件详情里的说明文档（Markdown） */
  readonly detail: string;
  readonly components: readonly PluginComponent[];
  /** 「给谁用」收窄了没有；给了谁（和空间插件同一套资源授权，预置插件只有使用一档；没收窄时含「全体成员 使用」） */
  readonly narrowed: boolean;
  readonly grants: readonly { readonly subject: string; readonly action: Action }[];
}

/** 成员看到的一行：locked 是管理员定了全员启用，自己不能关 */
export interface MyPlugin {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly locked: boolean;
  /** 这个插件带的 / 命令（还没建对话的新对话页靠它列命令） */
  readonly commands: readonly ConversationCommand[];
  readonly detail: string;
  readonly components: readonly PluginComponent[];
}

const modeOf = (value: unknown): PluginMode =>
  PLUGIN_MODES.find((mode) => mode.value === value)?.value ?? 'off';

function listOf<T>(body: unknown, item: (value: Record<string, unknown>) => T | undefined): readonly T[] {
  const raw = isRecord(body) && Array.isArray(body.plugins) ? body.plugins : [];
  return raw.flatMap((value: unknown) => {
    const parsed = isRecord(value) ? item(value) : undefined;
    return parsed ? [parsed] : [];
  });
}

function workspacePluginOf(r: Record<string, unknown>): WorkspacePlugin | undefined {
  const key = str(r.key);
  if (!key) return undefined;
  return {
    key,
    name: str(r.name) || key,
    description: str(r.description) ?? '',
    mode: modeOf(r.mode),
    detail: str(r.detail) ?? '',
    components: componentsOf(r.components),
    narrowed: bool(r.narrowed),
    grants: parseList(r.grants, grantOf),
  };
}

function myPluginOf(r: Record<string, unknown>): MyPlugin | undefined {
  const key = str(r.key);
  if (!key) return undefined;
  return {
    key,
    name: str(r.name) || key,
    description: str(r.description) ?? '',
    enabled: bool(r.enabled),
    locked: bool(r.locked),
    commands: parseCommands(r.commands),
    detail: str(r.detail) ?? '',
    components: componentsOf(r.components),
  };
}

export async function listWorkspacePlugins(): Promise<readonly WorkspacePlugin[]> {
  return listOf(await request<unknown>(workspacePath('/plugins')), workspacePluginOf);
}

export async function setPluginMode(key: string, mode: PluginMode): Promise<void> {
  await updateBuiltinPlugin(key, { mode });
}

/** 改预置插件的档、给谁用（没给的项不动；给谁用整体替换，只有使用一档） */
export async function updateBuiltinPlugin(
  key: string,
  changes: {
    readonly mode?: PluginMode;
    readonly grants?: readonly { readonly subject: string; readonly action: Action }[];
  },
): Promise<void> {
  await request<unknown>(workspacePath(`/plugins/${encodeURIComponent(key)}`), {
    method: 'PUT',
    body: changes,
  });
}

export async function listMyPlugins(): Promise<readonly MyPlugin[]> {
  return listOf(await request<unknown>(workspacePath('/me/plugins')), myPluginOf);
}

export async function switchMyPlugin(key: string, enabled: boolean): Promise<void> {
  await request<unknown>(workspacePath(`/me/plugins/${encodeURIComponent(key)}`), {
    method: 'PUT',
    body: { enabled },
  });
}

// ---- 上传的插件：空间插件（管理员传、授权给人）与个人插件（成员自己传） ----

/** 适用于：cloud 云端对话、device 本机对话（桌面端） */
export type PluginTarget = 'cloud' | 'device';
export const PLUGIN_TARGETS: readonly { readonly value: PluginTarget; readonly label: string }[] = [
  { value: 'cloud', label: '云端对话' },
  { value: 'device', label: '本机对话' },
];

/** 空间插件的档：传完默认关闭 */
export const UPLOAD_MODES: readonly { readonly value: PluginMode; readonly label: string }[] = [
  { value: 'off', label: '关闭' },
  { value: 'on', label: '默认启用' },
  { value: 'optional', label: '可选' },
];

/** 静态扫描出的能力（只提示）：键 → 给人看的说法 */
/** 能力里的一项：插件在官方客户端里有自己的一页（桌面端能嵌进来打开，插槽 plugins.page） */
export const OFFICIAL_PAGE = 'official-page';
/** 能力里的一项：插件带了自己的配置页（同样在桌面端打开） */
export const OFFICIAL_CONFIG = 'official-config';

export const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  fs: '用到文件接口',
  'fs-write': '写文件',
  process: '执行命令',
  threads: '开工作线程',
  'all-sessions': '读全部会话',
  network: '联网',
  env: '读环境变量',
  'llm-stream': '监听模型调用',
  'agent-tools': '调对话里的工具（知识库、MCP）',
  subagents: '派子智能体',
  // 界面在清单里声明了能连、能加载资源的外部地址（宿主代码的「联网」是上面那项）
  'ui-network': '界面联网',
  [OFFICIAL_PAGE]: '有自己的页面',
  [OFFICIAL_CONFIG]: '有配置页',
};

export const PLUGIN_ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;

/** 上传的插件的试装状态（开了试装、又是空间插件才试装；个人插件、没开试装时一律 ready） */
export type UploadStatus = 'checking' | 'ready' | 'failed';

const statusOf = (value: unknown): UploadStatus =>
  value === 'checking' || value === 'failed' ? value : 'ready';

export interface UploadedPlugin {
  readonly id: string;
  /** 包名 */
  readonly name: string;
  /** 作者在语言文件里写的标题；没写为空，界面上显示包名 */
  readonly title: string;
  readonly version: string;
  readonly description: string;
  readonly components: readonly PluginComponent[];
  readonly scope: 'workspace' | 'personal';
  /** 个人插件的属主；空间插件为空 */
  readonly owner: string;
  readonly mode: PluginMode;
  readonly targets: readonly PluginTarget[];
  readonly capabilities: readonly string[];
  /** checking 试装中、ready 可用、failed 没通过（原因在 reason）；只有可用的生效 */
  readonly status: UploadStatus;
  readonly reason: string;
  /** 试装时看到它新增的工具 */
  readonly tools: readonly string[];
  /** 空间插件「给谁用」收窄了没有；给了谁、各是什么档（使用、编辑、管理；没收窄时含「全体成员 使用」） */
  readonly narrowed: boolean;
  readonly grants: readonly { readonly subject: string; readonly action: Action }[];
  /** 包名在禁用清单里 */
  readonly blocked: boolean;
  /** 个人插件：本人已经提交给管理员 */
  readonly submitted: boolean;
  /** 个人插件：管理员退回了最近一次提交，这是原因；没退回为空 */
  readonly rejection: string;
  /** 界面清单（package.json 的 knowwork.ui）：界面放在哪、对话卡片绑哪些工具 */
  readonly ui: readonly PluginUi[];
  /** 只给界面调的工具（智能体看不到） */
  readonly appOnlyTools: readonly string[];
  /** 包里带了官方客户端的界面：我们的页面不显示，工具和技能照常 */
  readonly officialClient: boolean;
  /** 从哪来：upload 上传的、npm 从 npm 添加的 */
  readonly source: 'upload' | 'npm';
  /** 正在从 npm 取这一版（还没有压缩包） */
  readonly fetching: boolean;
  /** 待生效的新版本（取包、试装通过了才换上）；没有为 undefined */
  readonly update?: PluginUpdate;
  /** 为什么不能给云端对话用；能用时为空 */
  readonly cloudBlockers: readonly string[];
  /** 装上以后要知道的（只改官方界面的装上没有效果这类） */
  readonly notes: readonly string[];
}

export interface PluginSettings {
  readonly allowPersonal: boolean;
  readonly allowPersonalDevice: boolean;
  readonly blocked: readonly string[];
}

export interface WorkspaceUploads {
  readonly plugins: readonly UploadedPlugin[];
  readonly memberPlugins: readonly UploadedPlugin[];
  readonly settings: PluginSettings;
  /** 这个部署开没开试装：开了空间插件试装通过才给云端对话用（进共享宿主），没开只在本机对话（桌面端）里生效 */
  readonly cloudAvailable: boolean;
  /** 部署开没开插件界面联网：没开时界面在清单里声明的地址不生效 */
  readonly uiNetwork: boolean;
  /** 能不能从 npm 添加（取包在会话沙箱里做，部署没开沙箱就不行） */
  readonly npmAvailable: boolean;
}

/** 「我的插件」里上传的一行 */
export interface MyUpload {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly version: string;
  readonly description: string;
  readonly components: readonly PluginComponent[];
  readonly scope: 'workspace' | 'personal';
  readonly targets: readonly PluginTarget[];
  readonly capabilities: readonly string[];
  readonly status: UploadStatus;
  readonly reason: string;
  readonly tools: readonly string[];
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly blocked: boolean;
  /** 自己装的：已经提交给管理员 */
  readonly submitted: boolean;
  /** 自己装的：管理员退回了最近一次提交，这是原因；没退回为空 */
  readonly rejection: string;
  /** 界面清单（package.json 的 knowwork.ui）：界面放在哪、对话卡片绑哪些工具 */
  readonly ui: readonly PluginUi[];
  /** 只给界面调的工具（智能体看不到） */
  readonly appOnlyTools: readonly string[];
  /** 包里带了官方客户端的界面：我们的页面不显示，工具和技能照常 */
  readonly officialClient: boolean;
  /** 待生效的新版本（同名再传、原来那一版能用时单独试装，通过了才换上）；没有为 undefined */
  readonly update?: PluginUpdate;
}

/** 待生效的新版本：版本、试装状态、没通过的原因 */
export interface PluginUpdate {
  readonly version: string;
  readonly status: UploadStatus;
  readonly reason: string;
}

const updateOf = (value: unknown): PluginUpdate | undefined =>
  isRecord(value)
    ? { version: str(value.version) ?? '', status: statusOf(value.status), reason: str(value.reason) ?? '' }
    : undefined;

export interface MyUploads {
  readonly plugins: readonly MyUpload[];
  readonly canInstall: boolean;
  readonly canInstallDevice: boolean;
  /** 部署开没开试装：开了，管理员给我的空间插件能在云端对话里用（个人插件只给本机） */
  readonly cloudAvailable: boolean;
  /** 部署开没开插件界面联网 */
  readonly uiNetwork: boolean;
}

const targetsOf = (value: unknown): readonly PluginTarget[] =>
  PLUGIN_TARGETS.map((target) => target.value).filter((target) => strings(value).includes(target));

function uploadedOf(value: unknown): UploadedPlugin | undefined {
  if (!isRecord(value)) return undefined;
  const id = str(value.id);
  const name = str(value.name);
  if (!id || !name) return undefined;
  return {
    id,
    name,
    title: str(value.title) ?? '',
    version: str(value.version) ?? '',
    description: str(value.description) ?? '',
    components: componentsOf(value.components),
    scope: value.scope === 'personal' ? 'personal' : 'workspace',
    owner: str(value.owner) ?? '',
    mode: modeOf(value.mode),
    targets: targetsOf(value.targets),
    capabilities: strings(value.capabilities),
    status: statusOf(value.status),
    reason: str(value.reason) ?? '',
    tools: strings(value.tools),
    narrowed: bool(value.narrowed),
    grants: parseList(value.grants, grantOf),
    blocked: bool(value.blocked),
    submitted: bool(value.submitted),
    rejection: str(value.rejection) ?? '',
    ui: parseList(value.ui, parsePluginUi),
    appOnlyTools: strings(value.app_only_tools),
    officialClient: bool(value.official_client),
    source: value.source === 'npm' ? 'npm' : 'upload',
    fetching: bool(value.fetching),
    update: updateOf(value.update),
    cloudBlockers: strings(value.cloud_blockers),
    notes: strings(value.notes),
  };
}

function myUploadOf(value: unknown): MyUpload | undefined {
  if (!isRecord(value)) return undefined;
  const id = str(value.id);
  const name = str(value.name);
  if (!id || !name) return undefined;
  return {
    id,
    name,
    title: str(value.title) ?? '',
    version: str(value.version) ?? '',
    description: str(value.description) ?? '',
    components: componentsOf(value.components),
    scope: value.scope === 'personal' ? 'personal' : 'workspace',
    targets: targetsOf(value.targets),
    capabilities: strings(value.capabilities),
    status: statusOf(value.status),
    reason: str(value.reason) ?? '',
    tools: strings(value.tools),
    enabled: bool(value.enabled),
    locked: bool(value.locked),
    blocked: bool(value.blocked),
    submitted: bool(value.submitted),
    rejection: str(value.rejection) ?? '',
    ui: parseList(value.ui, parsePluginUi),
    appOnlyTools: strings(value.app_only_tools),
    officialClient: bool(value.official_client),
    ...(updateOf(value.update) ? { update: updateOf(value.update) } : {}),
  };
}

function settingsOf(value: unknown): PluginSettings {
  const r = isRecord(value) ? value : {};
  return {
    allowPersonal: bool(r.allow_personal, true),
    allowPersonalDevice: bool(r.allow_personal_device, true),
    blocked: strings(r.blocked),
  };
}

const targetQuery = (targets: readonly PluginTarget[]) => `?targets=${targets.join(',')}`;

export async function listWorkspaceUploads(): Promise<WorkspaceUploads> {
  const body = await request<unknown>(workspacePath('/plugins/uploads'));
  const r = isRecord(body) ? body : {};
  return {
    plugins: parseList(r.plugins, uploadedOf),
    memberPlugins: parseList(r.member_plugins, uploadedOf),
    settings: settingsOf(r.settings),
    cloudAvailable: bool(r.cloud_available),
    uiNetwork: bool(r.ui_network),
    npmAvailable: bool(r.npm_available),
  };
}

export async function uploadWorkspacePlugin(
  archive: Blob,
  targets: readonly PluginTarget[],
): Promise<UploadedPlugin | undefined> {
  const made = await request<unknown>(workspacePath(`/plugins/uploads${targetQuery(targets)}`), {
    method: 'POST',
    raw: archive,
    contentType: 'application/octet-stream', // .tgz、.zip 都收，格式由业务服务看内容认
  });
  return uploadedOf(made);
}

/** 从 npm 添加空间插件：后台取包、补齐依赖，再走和上传一样的检查、试装；空间里已有的是升级 */
export async function addNpmPlugin(name: string, version: string): Promise<void> {
  await request<unknown>(workspacePath('/plugins/uploads/npm'), { method: 'POST', body: { name, version } });
}

const TIER_VALUES: readonly Action[] = ['use', 'edit', 'owner'];

/** 空间插件上的一条授权（给谁、什么档）；档认不出的不要 */
function grantOf(value: unknown): { readonly subject: string; readonly action: Action } | undefined {
  if (!isRecord(value)) return undefined;
  const subject = str(value.subject);
  const action = TIER_VALUES.find((tier) => tier === value.action);
  return subject && action ? { subject, action } : undefined;
}

export async function updateWorkspacePlugin(
  id: string,
  changes: {
    readonly mode?: PluginMode;
    readonly targets?: readonly PluginTarget[];
    /** 给谁用（带档位），整体替换 */
    readonly grants?: readonly { readonly subject: string; readonly action: Action }[];
  },
): Promise<void> {
  await request<unknown>(workspacePath(`/plugins/uploads/${encodeURIComponent(id)}`), {
    method: 'PUT',
    body: changes,
  });
}

export async function deleteWorkspacePlugin(id: string): Promise<void> {
  await request<unknown>(workspacePath(`/plugins/uploads/${encodeURIComponent(id)}`), { method: 'DELETE' });
}

export async function savePluginSettings(settings: PluginSettings): Promise<void> {
  await request<unknown>(workspacePath('/plugins/settings'), {
    method: 'PUT',
    body: {
      allow_personal: settings.allowPersonal,
      allow_personal_device: settings.allowPersonalDevice,
      blocked: settings.blocked,
    },
  });
}

export async function listMyUploads(): Promise<MyUploads> {
  const body = await request<unknown>(workspacePath('/me/plugins/uploads'));
  const r = isRecord(body) ? body : {};
  return {
    plugins: parseList(r.plugins, myUploadOf),
    canInstall: bool(r.can_install, true),
    canInstallDevice: bool(r.can_install_device, true),
    cloudAvailable: bool(r.cloud_available),
    uiNetwork: bool(r.ui_network),
  };
}

export async function uploadMyPlugin(archive: Blob, targets: readonly PluginTarget[]): Promise<void> {
  await request<unknown>(workspacePath(`/me/plugins/uploads${targetQuery(targets)}`), {
    method: 'POST',
    raw: archive,
    contentType: 'application/octet-stream', // .tgz、.zip 都收，格式由业务服务看内容认
  });
}

export async function switchMyUpload(id: string, enabled: boolean): Promise<void> {
  await request<unknown>(workspacePath(`/me/plugins/uploads/${encodeURIComponent(id)}`), {
    method: 'PUT',
    body: { enabled },
  });
}

export async function deleteMyPlugin(id: string): Promise<void> {
  await request<unknown>(workspacePath(`/me/plugins/uploads/${encodeURIComponent(id)}`), {
    method: 'DELETE',
  });
}

/** 把我装的个人插件提交给管理员：管理员可以把它转成空间插件、授权给别人 */
export async function submitMyPlugin(id: string): Promise<void> {
  await request<unknown>(workspacePath(`/me/plugins/uploads/${encodeURIComponent(id)}/submit`), {
    method: 'POST',
  });
}

/** 撤回我提交的个人插件（管理员还没处理的那份） */
export async function withdrawMyPlugin(id: string): Promise<void> {
  await request<unknown>(workspacePath(`/me/plugins/uploads/${encodeURIComponent(id)}/withdraw`), {
    method: 'POST',
  });
}

/**
 * 上传插件的说明文档（上传时从包里读的 Markdown）。admin：插件管理页，能看空间里的任何一个；
 * 否则走「我的插件」，只能看给了我的和我自己装的。
 */
export async function fetchUploadDetail(id: string, admin: boolean): Promise<string> {
  const base = admin ? '/plugins/uploads' : '/me/plugins/uploads';
  const body = await request<unknown>(workspacePath(`${base}/${encodeURIComponent(id)}/detail`));
  return (isRecord(body) && str(body.detail)) || '';
}

/** 管理员退回成员提交的个人插件，要写原因（提交人在插件页看得到） */
export async function rejectMemberPlugin(id: string, reason: string): Promise<void> {
  await request<unknown>(workspacePath(`/plugins/uploads/${encodeURIComponent(id)}/reject`), {
    method: 'POST',
    body: { reason },
  });
}

/** 管理员把成员的个人插件转成空间插件（同一份压缩包，转完默认启用、给全体成员） */
export async function adoptMemberPlugin(id: string): Promise<void> {
  await request<unknown>(workspacePath(`/plugins/uploads/${encodeURIComponent(id)}/adopt`), {
    method: 'POST',
  });
}

/** 新对话页的 / 命令：自己开着的预置插件带的那些（建了对话以后以执行的一方列的为准） */
export async function listNewChatCommands(): Promise<readonly ConversationCommand[]> {
  const seen = new Set<string>();
  return (await listMyPlugins())
    .filter((plugin) => plugin.enabled)
    .flatMap((plugin) => plugin.commands)
    .filter((command) => !seen.has(command.name) && seen.add(command.name) !== undefined);
}
