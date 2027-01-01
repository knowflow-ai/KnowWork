/** 会话接口封装（server/src/knowwork_server/conversations/api.py）。 */
import { randomHex } from '../utils/randomId';
import { ApiError, request, seg } from './http';
import { mentionBody, type Mention } from './mentions';
import { isRecord, listOf, str, text } from './parse';
import { workspacePath } from './workspace';

export type SendMode = 'followup' | 'steer';

export const MAX_MESSAGE_LENGTH = 200_000;
export const MAX_TITLE_LENGTH = 200;
export const PAGE_SIZE = 30;

export function validateMessage(value: string): string | null {
  if (!value.trim()) return '请输入内容';
  if (value.length > MAX_MESSAGE_LENGTH) return '内容太长，请精简到 20 万字以内';
  return null;
}

export function validateTitle(value: string): string | null {
  if (!value.trim()) return '请输入名称';
  if (value.trim().length > MAX_TITLE_LENGTH) return `名称不能超过 ${MAX_TITLE_LENGTH} 个字`;
  return null;
}

/** 对话的来源之一：智能体在用户设备上执行（原生应用的本机宿主）。这种对话只能在那台设备上继续，别处只读 */
export const DEVICE_SOURCE = 'device';

export interface ConversationSummary {
  readonly id: string;
  readonly title: string;
  /** 从哪来：IM 机器人认人时私聊的会话为平台（wecom 等）、在用户设备上执行的为 device，侧栏打来源标记；网页上开的为空 */
  readonly source: string;
  /** 会话预设（例如造插件的创造模式）；普通对话为空 */
  readonly preset: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  /** 侧栏会话状态（服务端 conversations/states.py）：最近一轮还在跑 */
  readonly running: boolean;
  /** 这一轮停下来在等人：approval 等审批、input 等回答提问、plan 等审阅计划；不在等为 null */
  readonly waiting: 'approval' | 'input' | 'plan' | null;
  /** 有没看过的回答（最近结束的一轮比看到的新，或手动标了未读） */
  readonly unread: boolean;
  /** 没看过，且最近结束的一轮失败了 */
  readonly failed: boolean;
  /** 本人置顶、归档的时间（服务端 conversations/organize.py），没有为 null */
  readonly pinnedAt: string | null;
  readonly archivedAt: string | null;
}

export interface ConversationPage {
  readonly items: readonly ConversationSummary[];
  /** 下一页的游标（交回给 before）；没有下一页时为 null。 */
  readonly next: string | null;
}

function parseSummary(value: unknown): ConversationSummary | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  if (!id) return undefined;
  return {
    id,
    title: str(value.title) ?? '',
    source: str(value.source) ?? '',
    preset: str(value.preset) ?? '',
    createdAt: text(value.createdAt) ?? null,
    updatedAt: text(value.updatedAt) ?? null,
    running: value.running === true,
    waiting:
      value.waiting === 'approval' || value.waiting === 'input' || value.waiting === 'plan'
        ? value.waiting
        : null,
    unread: value.unread === true,
    failed: value.failed === true,
    pinnedAt: text(value.pinnedAt) ?? null,
    archivedAt: text(value.archivedAt) ?? null,
  };
}

/** 一段对话的基本信息（对话页按来源决定操作交给谁）。 */
export async function getConversation(conversationId: string): Promise<ConversationSummary | null> {
  return parseSummary(await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}`))) ?? null;
}

/** 列表里列不列已归档的：hide 不列（默认）、only 只列、all 都列（左栏的归档筛选） */
export type ArchivedFilter = 'hide' | 'only' | 'all';

export async function listConversations(
  before?: string | null,
  options: { readonly limit?: number; readonly archived?: ArchivedFilter } = {},
): Promise<ConversationPage> {
  const body = await request<unknown>(workspacePath('/conversations'), {
    query: {
      limit: options.limit ?? PAGE_SIZE,
      before: before ?? undefined,
      archived: options.archived && options.archived !== 'hide' ? options.archived : undefined,
    },
  });
  const record = isRecord(body) ? body : {};
  return { items: listOf(record.items, parseSummary), next: text(record.next) ?? null };
}

/** 本人置顶的对话，最近置顶的在前，不分页（左栏置顶区不论多久没动都列出来） */
export async function listPinnedConversations(): Promise<readonly ConversationSummary[]> {
  const body = await request<unknown>(workspacePath('/conversations'), { query: { pinned: 'true' } });
  return listOf(isRecord(body) ? body.items : undefined, parseSummary);
}

/** 在跑的一类工作（官方 SessionActivity）：turn 本轮回答、subagent 子智能体、job 后台任务、schedule 定时任务 */
export interface ConversationActivity {
  readonly kind: string;
  readonly items?: readonly { readonly id: string; readonly label?: string | null }[];
}

/** 归档被拒（还有工作在跑）时 ApiError 带的在跑工作；不是这种拒绝为 undefined */
export function activityOfRefusal(error: unknown): readonly ConversationActivity[] | undefined {
  if (!(error instanceof ApiError) || error.code !== 'conversation_active') return undefined;
  const activity = error.detail?.activity;
  return Array.isArray(activity)
    ? activity.filter(
        (entry): entry is ConversationActivity => isRecord(entry) && typeof entry.kind === 'string',
      )
    : [];
}

function organize(conversationId: string, action: 'pin' | 'archive', on: boolean, stop = false) {
  return request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/${action}`), {
    method: on ? 'PUT' : 'DELETE',
    query: stop ? { stop: 'true' } : undefined,
  });
}

/** 置顶、取消置顶（已归档的不能置顶，409 conversation_archived） */
export function pinConversation(conversationId: string, pinned: boolean): Promise<unknown> {
  return organize(conversationId, 'pin', pinned);
}

/** 归档：还有工作在跑时 409 conversation_active（activityOfRefusal 取出在跑的工作）；stop 为真时先归档再停掉 */
export function archiveConversation(
  conversationId: string,
  options: { readonly stop?: boolean } = {},
): Promise<unknown> {
  return organize(conversationId, 'archive', true, options.stop === true);
}

export function unarchiveConversation(conversationId: string): Promise<unknown> {
  return organize(conversationId, 'archive', false);
}

/** 搜索命中的对话：snippet 是命中的那句话的一段（field 说是问的话还是回答），只有标题命中时为空。 */
export interface ConversationHit extends ConversationSummary {
  readonly snippet: string;
  readonly field: 'title' | 'prompt' | 'response';
}

/** 侧栏的搜索：标题、每轮问的话和回答正文里有 query 的对话，最近有动静的在前。 */
export async function searchConversations(query: string): Promise<readonly ConversationHit[]> {
  const body = await request<unknown>(workspacePath('/conversations/search'), { query: { q: query } });
  const record = isRecord(body) ? body : {};
  return listOf(record.items, (value) => {
    const summary = parseSummary(value);
    if (!summary || !isRecord(value)) return undefined;
    const field = value.field === 'prompt' || value.field === 'response' ? value.field : 'title';
    return { ...summary, snippet: str(value.snippet) ?? '', field };
  });
}

/** 新建会话时带上第一条消息的 @ 与回答方式：服务端建会话就按它定运行配置，第一条消息不用先开再重开。 */
export interface FirstTurn {
  readonly answerMode?: AnswerMode;
  readonly mentions?: readonly Mention[];
}

/**
 * 建对话时要挂的东西（服务端 conversations/scopes.py 的 ScopeClaim）：扩展登记的类型（例如 expert）与那一项的 id。
 * 建出来就挂上，之后按它的范围与身份来；不管在哪执行都是这一个。
 */
export interface ScopeClaim {
  readonly kind: string;
  readonly id: string;
}

export async function createConversation(
  title: string,
  first: FirstTurn = {},
  scope?: ScopeClaim,
  preset?: string,
): Promise<{ readonly id: string; readonly title: string; readonly preset?: string }> {
  const { answerMode, mentions = [] } = first;
  // 第一轮的回答方式：服务端按它定进不进「最近」（只在扩展页面里用的方式，例如扩展页面右栏里的对话，不进）
  const firstTurn = {
    ...(answerMode ? { answer_mode: answerMode } : {}),
    ...(mentions.length > 0 ? { mentions: mentions.map(mentionBody) } : {}),
  };
  const body = await request<unknown>(workspacePath('/conversations'), {
    method: 'POST',
    body: {
      title: title.slice(0, MAX_TITLE_LENGTH),
      ...(Object.keys(firstTurn).length > 0 ? { first_turn: firstTurn } : {}),
      ...(scope ? { scope: { kind: scope.kind, id: scope.id } } : {}),
      // 会话预设（例如造插件的创造模式）：建对话时定、之后不改
      ...(preset ? { preset } : {}),
    },
  });
  const id = isRecord(body) ? text(body.id) : undefined;
  if (!id) throw new Error('服务返回的数据不完整，请稍后重试');
  const selected = isRecord(body) ? str(body.preset) : undefined;
  return {
    id,
    title: isRecord(body) ? (str(body.title) ?? '') : '',
    ...(selected ? { preset: selected } : {}),
  };
}

/** 看到了：turn 是页面上看到的最近结束的那一轮（结束那一行是服务端后台写的，可能还没落库），不给就读到服务端此刻的 */
export function markConversationRead(conversationId: string, turn?: number): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/read`), {
    method: 'POST',
    body: turn === undefined ? {} : { turn },
  });
}

/** 手动标未读（侧栏行菜单）：下次打开之前一直算没看过 */
export function markConversationUnread(conversationId: string): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/unread`), { method: 'POST' });
}

export function renameConversation(conversationId: string, title: string): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}`), {
    method: 'PATCH',
    body: { title: title.trim().slice(0, MAX_TITLE_LENGTH) },
  });
}

export function deleteConversation(conversationId: string): Promise<void> {
  return request(workspacePath(`/conversations/${seg(conversationId)}`), { method: 'DELETE' });
}

/** 扩展给这段对话定的范围（服务端 conversations/scopes.py）：顶部显示的名字，和固定的回答方式（固定了就不让换）。 */
export interface ConversationScope {
  readonly label: string;
  readonly answerMode: AnswerMode | null;
}

export async function getConversationScope(conversationId: string): Promise<ConversationScope | null> {
  const body = await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/scope`));
  if (!isRecord(body)) return null;
  const label = text(body.label);
  return label ? { label, answerMode: text(body.answerMode) ?? null } : null;
}

/** 回答语言（服务端 kernel/locale.py）：不传时服务端按提问里有没有汉字判断。 */
export type ReplyLanguage = 'zh' | 'en';

export const REPLY_LANGUAGES: readonly { readonly value: ReplyLanguage; readonly label: string }[] = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
];

/**
 * 回答方式（服务端 conversations/answer_modes.py）：内置智能体、只查知识库（检索与阅读）的快速问答，扩展可以再登记别的。
 * 每条消息都带，会话中途可以换；快速问答不能带附件，@ 的技能不算。可选的项从服务端取（listAnswerModes）。
 */
export type AnswerMode = string;

export interface AnswerModeOption {
  readonly id: AnswerMode;
  readonly label: string;
  readonly description: string;
}

/** 内置的两种：可选项取到之前、取不到时用 */
export const BUILT_IN_ANSWER_MODES: readonly AnswerModeOption[] = [
  { id: 'agent', label: '智能体', description: '能用技能、读文件、执行任务，适合复杂的事' },
  { id: 'quick', label: '快速问答', description: '只查知识库，回答更快' },
];

/** 这个空间里我能选的回答方式；服务端没给出可用的就用内置两种。 */
export async function listAnswerModes(): Promise<readonly AnswerModeOption[]> {
  const body = await request<unknown>(workspacePath('/answer-modes'));
  const record = isRecord(body) ? body : {};
  const found = listOf(record.items, (value) => {
    if (!isRecord(value)) return undefined;
    const id = text(value.id);
    const label = text(value.label);
    return id && label ? { id, label, description: str(value.description) ?? '' } : undefined;
  });
  return found.length > 0 ? found : BUILT_IN_ANSWER_MODES;
}

/** 一条消息除了文字以外带的东西；不带的不发对应字段。 */
export interface SendExtras {
  /** 聊天页选的回答语言 */
  readonly language?: ReplyLanguage;
  /** 输入框里选的回答方式 */
  readonly answerMode?: AnswerMode;
  /** 本轮带的附件 id（输入框里已经传好暂存，发消息时服务端认领进会话） */
  readonly attachments?: readonly string[];
  /** 用户在上一轮回答上方撤掉的检索条件（照检索结果给的写法），这一轮检索时去掉 */
  readonly droppedConditions?: readonly string[];
  /** 输入框里 @ 的知识库、目录、文件、标签、技能 */
  readonly mentions?: readonly Mention[];
  /** 输入框右下角选的对话模型（别名）；不带 = 这段对话沿用上次选的 */
  readonly model?: string;
}

/** 浏览器的时区（IANA 名字）：随每条消息带上，模型按它算「今天」；取不到就不带，服务端用部署时区。 */
export function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 发一句的请求（服务端 conversations/api.py 的 SendMessage）。云端发消息、在用户设备上执行的对话开始一轮收的是同一个：
 * 只由 turnRequest 拼，来源原样交出去（不在业务服务上执行的，由那台设备交给业务服务准备这一轮）。
 */
export interface TurnRequest {
  readonly text: string;
  readonly mode: SendMode;
  readonly language?: ReplyLanguage;
  readonly time_zone?: string;
  readonly answer_mode?: AnswerMode;
  readonly attachments?: readonly string[];
  readonly dropped_conditions?: readonly string[];
  readonly mentions?: readonly Record<string, unknown>[];
  readonly model?: string;
}

export function turnRequest(value: string, mode: SendMode, extras: SendExtras = {}): TurnRequest {
  const { language, answerMode, attachments = [], droppedConditions = [], mentions = [], model } = extras;
  const timeZone = browserTimeZone();
  return {
    text: value,
    mode,
    ...(language ? { language } : {}),
    ...(timeZone ? { time_zone: timeZone } : {}),
    ...(answerMode ? { answer_mode: answerMode } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(droppedConditions.length > 0 ? { dropped_conditions: droppedConditions } : {}),
    ...(mentions.length > 0 ? { mentions: mentions.map(mentionBody) } : {}),
    ...(model ? { model } : {}),
  };
}

export function sendMessage(
  conversationId: string,
  turn: TurnRequest,
  requestKey = randomHex(),
): Promise<{ messageId: string }> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/messages`), {
    method: 'POST',
    headers: { 'Idempotency-Key': requestKey },
    body: turn,
  });
}

/** 输入框能选的一个对话模型（服务端 models/api.py 的 chat-models）。 */
export interface ChatModelOption {
  readonly alias: string;
  readonly name: string;
  /** 能看图 */
  readonly vision: boolean;
  /** 平台的默认模型 */
  readonly isDefault: boolean;
}

export interface ChatModels {
  readonly items: readonly ChatModelOption[];
  /** 默认选哪个：这段对话上次用的；新对话用这个人上次用的；都没有用默认模型 */
  readonly selected: string | null;
}

export async function listChatModels(conversationId?: string): Promise<ChatModels> {
  const query = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : '';
  const body = await request<unknown>(workspacePath(`/chat-models${query}`));
  const record = isRecord(body) ? body : {};
  const items = listOf(record.items, (value) => {
    if (!isRecord(value)) return undefined;
    const alias = text(value.alias);
    if (!alias) return undefined;
    return {
      alias,
      name: str(value.name) ?? alias,
      vision: value.vision === true,
      isDefault: value.default === true,
    };
  });
  const selected = text(record.selected);
  return { items, selected: selected && items.some((m) => m.alias === selected) ? selected : null };
}

/**
 * 预热对话：输入框里加了附件、快要发消息时调，服务端先把宿主上的对话和沙箱容器备好（空闲半小时会被回收，冷着发要多等
 * 两三秒）。尽力而为，结果不用管。
 */
export function warmConversation(conversationId: string): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/warm`), { method: 'POST' });
}

export function cancelRun(conversationId: string, requestKey = randomHex()): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/cancel`), {
    method: 'POST',
    headers: { 'Idempotency-Key': requestKey },
  });
}

/** remember：批准并勾了「本会话内同类操作不再询问」，服务端记会话授权，之后同一工具不再弹审批。 */
export function decideApproval(
  conversationId: string,
  approvalId: string,
  allow: boolean,
  remember = false,
  requestKey = randomHex(),
): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/approvals/${seg(approvalId)}`), {
    method: 'POST',
    headers: { 'Idempotency-Key': requestKey },
    body: allow && remember ? { allow, scope: 'session' } : { allow },
  });
}

/** 一题的回答：selected 是选项原标签；单选题填了 custom 时 selected 留空；两者都空表示跳过。 */
export interface QuestionAnswer {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

export const MAX_ANSWER_LENGTH = 4000;

/** 回答 Agent 的一次提问，每题一条。问题已结束时报 ApiError，code 为 question_not_found。 */
export function answerQuestion(
  conversationId: string,
  questionId: string,
  answers: readonly QuestionAnswer[],
  requestKey = randomHex(),
): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/questions/${seg(questionId)}`), {
    method: 'POST',
    headers: { 'Idempotency-Key': requestKey },
    body: { answers },
  });
}

/**
 * 限时提问此刻还剩多久（宿主按官方截止时间算，毫秒）：只列前台还在等、限时的题，题号 → 剩余时长。
 * 页面据此交给官方提问卡片倒计时（interaction/questions.ts）。
 */
export async function questionDeadlines(conversationId: string): Promise<ReadonlyMap<string, number>> {
  const body = await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/questions`));
  const items = Array.isArray(body) ? body : [];
  return new Map(
    items.flatMap((item: unknown) => {
      if (typeof item !== 'object' || item === null) return [];
      const { id, state, remaining_ms: remaining } = item as Record<string, unknown>;
      return typeof id === 'string' && state === 'open' && typeof remaining === 'number'
        ? [[id, remaining] as const]
        : [];
    }),
  );
}

/** 排队栏：改一条排在下一轮的消息的原话（跟着的附件、@ 照留）；已经发出去报 404 */
export function editQueued(
  conversationId: string,
  itemId: string,
  text: string,
  requestKey = randomHex(),
): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/queue/${seg(itemId)}`), {
    headers: { 'Idempotency-Key': requestKey },
    method: 'PATCH',
    body: { text },
  });
}

/** 排队栏：删掉一条排着的消息 */
export function removeQueued(
  conversationId: string,
  itemId: string,
  requestKey = randomHex(),
): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/queue/${seg(itemId)}`), {
    headers: { 'Idempotency-Key': requestKey },
    method: 'DELETE',
  });
}

/** 排队栏：把一条排着的消息插话发送（交给正在跑的这一轮）；这一轮结束了报 409 */
export function steerQueued(
  conversationId: string,
  itemId: string,
  requestKey = randomHex(),
): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/queue/${seg(itemId)}/steer`), {
    headers: { 'Idempotency-Key': requestKey },
    method: 'POST',
  });
}

/** 停止以后接着发排着的消息；没有排着的报 404 */
export function resumeQueue(conversationId: string, requestKey = randomHex()): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/queue/resume`), {
    method: 'POST',
    headers: { 'Idempotency-Key': requestKey },
  });
}

/** 一件后台任务最近的输出；truncated 是前面还有、没给的 */
export interface WorkOutput {
  readonly text: string;
  readonly truncated: boolean;
}

export function parseWorkOutput(value: unknown): WorkOutput {
  const { text, truncated } = (value ?? {}) as { text?: unknown; truncated?: unknown };
  return { text: typeof text === 'string' ? text : '', truncated: truncated === true };
}

export function parseRunningWork(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.flatMap((item: unknown) => {
        const id = (item as { id?: unknown } | null)?.id;
        return typeof id === 'string' ? [id] : [];
      })
    : [];
}

/** 正在进行的工作：此刻还在跑的子智能体与后台任务的编号 */
export async function runningWork(conversationId: string): Promise<readonly string[]> {
  return parseRunningWork(
    await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/work`)),
  );
}

export async function workOutput(conversationId: string, workId: string): Promise<WorkOutput> {
  return parseWorkOutput(
    await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/work/${seg(workId)}/output`)),
  );
}

/** 单独停一个子智能体或后台任务；已经结束的报 404 */
export function stopWork(conversationId: string, workId: string): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/work/${seg(workId)}/stop`), {
    method: 'POST',
  });
}

/** 页面开着一道限时提问：续约认领，宿主照官方不自己到期（每 15 秒一次）。题不在了报 404，调用方忽略。 */
export function holdQuestion(conversationId: string, questionId: string): Promise<unknown> {
  return request(workspacePath(`/conversations/${seg(conversationId)}/questions/${seg(questionId)}/hold`), {
    method: 'POST',
  });
}

/** 限时提问的倒计时到了：结束前台等待，智能体先继续，问题仍可答 */
export function timeOutQuestion(conversationId: string, questionId: string): Promise<unknown> {
  return request(
    workspacePath(`/conversations/${seg(conversationId)}/questions/${seg(questionId)}/timeout`),
    {
      method: 'POST',
    },
  );
}

/**
 * 用户在输入框敲 / 的命令（DSH 官方 dsh-commands，插件登记）：按对话列出、执行。执行直接作用在这段对话的智能体上，
 * 不发给模型；结果当场返回，也记进事件（刷新后从事件里画命令气泡）。云端经业务服务，本机经桌面端，格式一样。
 */
export interface ConversationCommand {
  /** 不带斜杠的名字，例如 goal */
  readonly name: string;
  readonly description: string;
  /** 参数的写法提示，例如 [<objective>|clear|pause|resume] */
  readonly hint?: string;
  /** 官方命令的稳定编号（界面认它给官方命令写中文说明）；插件自己的没有 */
  readonly definitionId?: string;
}

export interface CommandOutcome {
  readonly commandId: string;
  readonly kind: 'success' | 'error';
  readonly text?: string;
}

export const MAX_COMMAND_LINE = 4000;

function commandOf(value: unknown): ConversationCommand | undefined {
  if (!isRecord(value)) return undefined;
  const name = str(value.name);
  if (!name || !/^[a-z0-9_-]+$/.test(name)) return undefined;
  const hint = text(value.hint);
  const definitionId = text(value.definitionId) ?? text(value.definition_id);
  return {
    name,
    description: str(value.description) ?? '',
    ...(hint ? { hint } : {}),
    ...(definitionId ? { definitionId } : {}),
  };
}

/** 接口或桌面端交来的命令清单（{ commands: [...] } 或直接是数组） */
export function parseCommands(body: unknown): readonly ConversationCommand[] {
  const raw = isRecord(body) ? body.commands : body;
  return listOf(Array.isArray(raw) ? raw : [], commandOf);
}

export function parseCommandOutcome(body: unknown): CommandOutcome {
  const r = isRecord(body) ? body : {};
  const commandId = str(r.commandId) ?? str(r.command_id) ?? '';
  const outcomeText = text(r.text);
  return {
    commandId,
    kind: r.kind === 'error' ? 'error' : 'success',
    ...(outcomeText ? { text: outcomeText } : {}),
  };
}

export async function listCommands(conversationId: string): Promise<readonly ConversationCommand[]> {
  return parseCommands(
    await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/commands`)),
  );
}

/**
 * 长任务目标的自动续跑此刻开着没有。官方只记在宿主内存里、不进会话日志（会话重开、宿主重启后先关上，要「恢复」才再开），
 * 业务服务向宿主现取；宿主上没开着这段会话时按关着算（重开后官方就是关着的）
 */
export async function getGoalArmed(conversationId: string): Promise<boolean> {
  const body = await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/goal`));
  return isRecord(body) && body.armed === true;
}

export async function runCommand(conversationId: string, line: string): Promise<CommandOutcome> {
  return parseCommandOutcome(
    await request<unknown>(workspacePath(`/conversations/${seg(conversationId)}/commands`), {
      method: 'POST',
      body: { line },
    }),
  );
}

export function eventsUrl(conversationId: string): string {
  return workspacePath(`/conversations/${seg(conversationId)}/events`);
}

/**
 * 对话里的文件按路径读（方案 7.7.3）：content 是原件，preview 是给 PDF 阅读器的 PDF（Word、PPT 转换后的，PDF 原样）。
 * 路径照模型写的样子交出去，服务端换算与核对。
 */
export function conversationFileUrl(
  conversationId: string,
  path: string,
  kind: 'content' | 'preview' = 'content',
): string {
  return `${workspacePath(`/conversations/${seg(conversationId)}/files/${kind}`)}?path=${encodeURIComponent(path)}`;
}
