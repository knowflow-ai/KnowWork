/**
 * 输入框 @ 的候选与发送格式（server conversations/mention_api.py、conversations/mentions.py）。
 *
 * 七种：知识库、目录（发送时展开成目录下的知识库）、文件、标签（都带所在知识库）、MCP 服务、技能、插件；
 * 另外是扩展登记的类型（例如数据源，type 是 extension，kind 是它的类型），选了的效果由扩展做，发消息时服务端核对权限。
 * 限定检索只认 id，名字只用来显示和告诉模型。@ 的 MCP 服务、插件只是「这一轮优先用它的工具」，不代表授权（插件的名字与
 * 工具名发消息时服务端按插件记录换上）。能 @ 的预置插件在这个接口里；上传的插件不在：输入框按这段对话的插件清单列（plugins/conversationPlugins.ts、
 * plugins/newChatMenu.ts），有右侧标签的 @ 时还打开它。
 */
import { request } from './http';
import { bool, isRecord, listOf, num, str, strings, text } from './parse';
import { workspacePath } from './workspace';

export type MentionType =
  'knowledge_base' | 'folder' | 'document' | 'tag' | 'mcp' | 'skill' | 'plugin' | 'extension';

/** 选中的一个 @。id 按类型：知识库全局 id、目录路径、文档引用、标签、MCP 服务标识、技能名、插件安装编号。 */
export interface Mention {
  readonly type: MentionType;
  readonly id: string;
  readonly name: string;
  /** 文件、标签所在的知识库（全局 id 与名字） */
  readonly base?: string;
  readonly baseName?: string;
  /** 目录下的知识库 */
  readonly bases?: readonly string[];
  /** 扩展的类型（type 是 extension 时） */
  readonly kind?: string;
  /** 扩展的类型名，例如「数据源」（服务端按登记的填，小标签上显示） */
  readonly label?: string;
}

export interface MentionBase {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly path: readonly string[];
  readonly tags: readonly string[];
  /** 能 @ 库里的文件、标签 */
  readonly pinnable: boolean;
}

export interface MentionSkill {
  readonly name: string;
  readonly description: string;
  /** 扩展登记的技能类型给人看的名字：/ 菜单里这一种单独成组、小标签写它；普通技能没有 */
  readonly kindLabel?: string;
  /** 给人看的名字（那种技能的名字常是自动生成的）；没有时用 name */
  readonly title?: string;
}

/** 能 @ 的 MCP 服务：工具已经在对话里的（不用连接的、已连接的）。 */
export interface MentionService {
  /** 服务标识，工具名前缀 mcp__标识__ 里那段 */
  readonly name: string;
  readonly title: string;
  readonly tools: number;
  readonly status: 'ready' | 'connected' | 'invalid';
}

export interface MentionDocument {
  readonly id: string;
  readonly title: string;
  readonly base: string;
  readonly baseName: string;
}

export interface MentionExtensionItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** 扩展登记的一种 @：菜单里一组。answerMode 是它效果最好的回答方式，别的方式里 @ 了它就提示切换。 */
export interface MentionExtension {
  readonly kind: string;
  readonly label: string;
  readonly effect: string;
  readonly answerMode?: string;
  readonly items: readonly MentionExtensionItem[];
}

/** 能 @ 的预置插件：id 是它的键，tools 是此刻能用的工具；没有界面（形状同上传的插件，菜单里合成一组） */
export interface MentionPreset {
  readonly id: string;
  readonly title: string;
  readonly tools: readonly string[];
  readonly ui: readonly never[];
}

export interface MentionOptions {
  readonly bases: readonly MentionBase[];
  readonly services: readonly MentionService[];
  readonly skills: readonly MentionSkill[];
  readonly extensions: readonly MentionExtension[];
  readonly plugins: readonly MentionPreset[];
}

const base = (path = '') => workspacePath(`/conversations/mention-options${path}`);

function parseBase(value: unknown): MentionBase | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  if (!id) return undefined;
  return {
    id,
    name: text(value.name) ?? id,
    description: str(value.description) ?? '',
    source: str(value.source) ?? '',
    path: strings(value.path),
    tags: strings(value.tags),
    pinnable: bool(value.pinnable),
  };
}

function parseSkill(value: unknown): MentionSkill | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name);
  if (!name) return undefined;
  const kindLabel = text(value.kindLabel);
  const title = text(value.title);
  return {
    name,
    description: str(value.description) ?? '',
    ...(kindLabel ? { kindLabel } : {}),
    ...(title ? { title } : {}),
  };
}

function parseService(value: unknown): MentionService | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name);
  if (!name) return undefined;
  const status = value.status === 'connected' || value.status === 'invalid' ? value.status : 'ready';
  return { name, title: text(value.title) ?? name, tools: num(value.tools) ?? 0, status };
}

function parsePreset(value: unknown): MentionPreset | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  return id ? { id, title: text(value.title) ?? id, tools: strings(value.tools), ui: [] } : undefined;
}

function parseExtensionItem(value: unknown): MentionExtensionItem | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  return id ? { id, name: text(value.name) ?? id, description: str(value.description) ?? '' } : undefined;
}

function parseExtension(value: unknown): MentionExtension | undefined {
  if (!isRecord(value)) return undefined;
  const kind = text(value.kind);
  const label = text(value.label);
  if (!kind || !label) return undefined;
  const answerMode = text(value.answer_mode);
  return {
    kind,
    label,
    effect: str(value.effect) ?? '',
    ...(answerMode ? { answerMode } : {}),
    items: listOf(value.items, parseExtensionItem),
  };
}

function parseDocument(value: unknown): MentionDocument | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const base = text(value.base);
  if (!id || !base) return undefined;
  return { id, title: text(value.title) ?? id, base, baseName: str(value.base_name) ?? base };
}

/** @ 候选；给了对话就按它的范围收窄（例如专家对话只列专家能查的库） */
export async function getMentionOptions(conversationId?: string): Promise<MentionOptions> {
  const data = await request<unknown>(
    base(),
    conversationId ? { query: { conversation_id: conversationId } } : undefined,
  );
  const body = isRecord(data) ? data : {};
  return {
    bases: listOf(body.bases, parseBase),
    services: listOf(body.services, parseService),
    skills: listOf(body.skills, parseSkill),
    extensions: listOf(body.extensions, parseExtension),
    plugins: listOf(body.plugins, parsePreset),
  };
}

export async function findMentionDocuments(
  query: string,
  conversationId?: string,
): Promise<readonly MentionDocument[]> {
  const data = await request<unknown>(base('/documents'), {
    query: { q: query, ...(conversationId ? { conversation_id: conversationId } : {}) },
  });
  return listOf(isRecord(data) ? data.documents : undefined, parseDocument);
}

/** 发送时的写法（SendMessage.mentions）。 */
export function mentionBody(mention: Mention): Record<string, unknown> {
  return {
    type: mention.type,
    id: mention.id,
    name: mention.name,
    ...(mention.base ? { base: mention.base, base_name: mention.baseName ?? mention.base } : {}),
    ...(mention.bases?.length ? { bases: mention.bases } : {}),
    ...(mention.kind ? { kind: mention.kind } : {}),
  };
}

/** 同一项只留一个：知识库、技能按 id，文件按文档，标签按「库 + 标签」，目录按路径，扩展的按「类型 + id」。 */
export function mentionKey(mention: Mention): string {
  return `${mention.type}:${mention.base ?? mention.kind ?? ''}:${mention.id}`;
}
