/**
 * 个人助理（server 的 assistant/）：员工把自己的助理接进飞书（扫码建应用，或填已有应用的凭据再发绑定码认领；看状态、
 * 检查配置、停用、移除），管理员开关这项功能、看全空间谁接了、停掉或移除某一个。机器人跑在宿主上的官方 IM 里。
 */
import { parseReadiness, type Readiness } from './channels';
import { request, seg } from './http';
import { bool, isRecord, listOf, num, str, text } from './parse';
import { workspacePath } from './workspace';

/** 官方接入服务报的运行状态 */
export type AssistantState =
  'running' | 'starting' | 'stopped' | 'unavailable' | 'conflict' | 'failed' | 'unknown';

export interface AssistantBot {
  readonly id: string;
  readonly label: string;
  readonly platform: string;
  readonly appId: string;
  readonly enabled: boolean;
  readonly userId: string;
  readonly createdAt: number;
  readonly state: AssistantState;
  readonly error: string;
  /** 填已有应用凭据接的，主人在飞书里私聊发绑定码之前是 false：这时它谁的消息都不理 */
  readonly bound: boolean;
}

/** 绑定码：在飞书里私聊机器人发这 6 位数字认领它；10 分钟有效、错 5 次作废 */
export interface AssistantBinding {
  readonly code: string;
  /** 毫秒 */
  readonly expiresAt: number;
}

export interface Assistants {
  /** 这个空间开没开放个人助理（关着时不能新接，已经接了的照旧） */
  readonly enabled: boolean;
  readonly bots: readonly AssistantBot[];
}

/** 一次扫码建机器人的进度：waiting 等扫码，done 建好了，failed、cancelled 带原因 */
export interface AssistantScan {
  readonly id: string;
  readonly state: 'waiting' | 'done' | 'failed' | 'cancelled';
  readonly url: string;
  readonly code: string;
  readonly botId: string;
  readonly error: string;
  /** 官方飞书注册的错误码：denied 在飞书里取消了创建，expired 二维码过期 */
  readonly errorCode: string;
}

const STATES: readonly AssistantState[] = [
  'running',
  'starting',
  'stopped',
  'unavailable',
  'conflict',
  'failed',
];

function parseBot(raw: unknown): AssistantBot | undefined {
  if (!isRecord(raw) || !str(raw.id)) return undefined;
  const state = STATES.find((s) => s === raw.state) ?? 'unknown';
  return {
    id: str(raw.id) ?? '',
    label: str(raw.label) ?? '',
    platform: str(raw.platform) ?? '',
    appId: str(raw.app_id) ?? '',
    enabled: bool(raw.enabled),
    userId: str(raw.user_id) ?? '',
    createdAt: num(raw.created_at) ?? 0,
    state,
    error: text(raw.error) ?? '',
    bound: raw.bound !== false,
  };
}

function parseBinding(raw: unknown): AssistantBinding {
  const body = isRecord(raw) ? raw : {};
  return { code: str(body.code) ?? '', expiresAt: num(body.expires_at) ?? 0 };
}

function parseAssistants(raw: unknown): Assistants {
  const body = isRecord(raw) ? raw : {};
  return { enabled: bool(body.enabled), bots: listOf(body.bots, parseBot) };
}

function parseScan(raw: unknown): AssistantScan {
  const body = isRecord(raw) ? raw : {};
  const state = str(body.state);
  return {
    id: str(body.id) ?? '',
    state: state === 'done' || state === 'failed' || state === 'cancelled' ? state : 'waiting',
    url: str(body.url) ?? '',
    code: str(body.code) ?? '',
    botId: str(body.bot_id) ?? '',
    error: str(body.error) ?? '',
    errorCode: str(body.error_code) ?? '',
  };
}

const mine = (path = '') => workspacePath(`/me/assistant${path}`);
const admin = (path = '') => workspacePath(`/assistant${path}`);

// ---- 员工自己的 ----

export async function fetchMyAssistants(): Promise<Assistants> {
  return parseAssistants(await request<unknown>(mine()));
}

export async function startAssistantScan(label: string): Promise<AssistantScan> {
  return parseScan(await request<unknown>(mine('/provisions'), { method: 'POST', body: { label } }));
}

/** 填已有飞书应用的凭据接：建好先待绑定，带回第一个绑定码 */
export async function connectExistingAssistant(input: {
  readonly label: string;
  readonly appId: string;
  readonly appSecret: string;
}): Promise<{ readonly bot: AssistantBot | undefined; readonly binding: AssistantBinding }> {
  const raw = await request<unknown>(mine('/bots'), {
    method: 'POST',
    body: { label: input.label, app_id: input.appId, app_secret: input.appSecret },
  });
  const body = isRecord(raw) ? raw : {};
  return { bot: parseBot(body.bot), binding: parseBinding(body.binding) };
}

/** 待绑定的个人助理换一个新绑定码（旧的作废） */
export async function renewAssistantBinding(botId: string): Promise<AssistantBinding> {
  return parseBinding(await request<unknown>(mine(`/bots/${seg(botId)}/binding`), { method: 'POST' }));
}

export async function getAssistantScan(id: string): Promise<AssistantScan> {
  return parseScan(await request<unknown>(mine(`/provisions/${seg(id)}`)));
}

export async function cancelAssistantScan(id: string): Promise<void> {
  await request(mine(`/provisions/${seg(id)}`), { method: 'DELETE' });
}

export async function checkMyAssistant(botId: string): Promise<Readiness> {
  return parseReadiness(await request<unknown>(mine(`/bots/${seg(botId)}/check`)));
}

export async function setMyAssistantEnabled(botId: string, enabled: boolean): Promise<void> {
  await request(mine(`/bots/${seg(botId)}`), { method: 'PATCH', body: { enabled } });
}

export async function removeMyAssistant(botId: string): Promise<void> {
  await request(mine(`/bots/${seg(botId)}`), { method: 'DELETE' });
}

// ---- 管理员 ----

export async function fetchWorkspaceAssistants(): Promise<Assistants> {
  return parseAssistants(await request<unknown>(admin()));
}

export async function setAssistantsAllowed(enabled: boolean): Promise<void> {
  await request(admin('/settings'), { method: 'PUT', body: { enabled } });
}

export async function checkAssistant(botId: string): Promise<Readiness> {
  return parseReadiness(await request<unknown>(admin(`/bots/${seg(botId)}/check`)));
}

export async function setAssistantEnabled(botId: string, enabled: boolean): Promise<void> {
  await request(admin(`/bots/${seg(botId)}`), { method: 'PATCH', body: { enabled } });
}

export async function removeAssistant(botId: string): Promise<void> {
  await request(admin(`/bots/${seg(botId)}`), { method: 'DELETE' });
}
