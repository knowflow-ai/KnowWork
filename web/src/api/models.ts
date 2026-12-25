/** 模型厂商、模型、连通测试与用量（server/src/knowwork_server/models/api.py）。
 * 厂商与模型全平台共用，接口在 /api/system 下、只给系统管理员；用量按空间。 */
import { request, seg } from './http';
import { bool, isRecord, listOf, num, str, strings, text } from './parse';
import { workspacePath } from './workspace';

const base = (path: string) => workspacePath(path);
const system = (path: string) => `/api/system${path}`;

export const CAPABILITIES = [
  { value: 'chat', label: '对话' },
  { value: 'embedding', label: '向量' },
  { value: 'rerank', label: '重排序' },
  { value: 'vision', label: '看图' },
] as const;

export function capabilityLabel(value: string): string {
  return CAPABILITIES.find((c) => c.value === value)?.label ?? value;
}

export interface Provider {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly baseUrl: string;
  readonly apiKeyConfigured: boolean;
  readonly apiKeyLast4: string;
  readonly enabled: boolean;
}

function parseProvider(value: unknown): Provider | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const name = text(value.name);
  if (!id || !name) return undefined;
  return {
    id,
    name,
    kind: str(value.kind) ?? '',
    baseUrl: str(value.base_url) ?? '',
    apiKeyConfigured: bool(value.api_key_configured),
    apiKeyLast4: str(value.api_key_last4) ?? '',
    enabled: bool(value.enabled, true),
  };
}

export async function listProviders(): Promise<readonly Provider[]> {
  return listOf(await request<unknown>(system('/model-providers')), parseProvider);
}

export interface ProviderInput {
  readonly name: string;
  readonly baseUrl: string;
  /** 新建时为空表示不设密钥；修改时 undefined 表示不改，空串表示清除。 */
  readonly apiKey?: string;
  readonly enabled: boolean;
}

const URL_PATTERN = /^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/;

export function validateBaseUrl(value: string): string | null {
  const url = value.trim();
  if (!url) return '请输入地址';
  if (url.length > 500 || !URL_PATTERN.test(url))
    return '地址须为 http(s):// 开头，不带账号密码、查询串或锚点';
  return null;
}

export function createProvider(input: ProviderInput): Promise<unknown> {
  return request(system('/model-providers'), {
    method: 'POST',
    body: {
      name: input.name.trim(),
      base_url: input.baseUrl.trim(),
      api_key: input.apiKey ? input.apiKey : null,
      enabled: input.enabled,
    },
  });
}

export function updateProvider(id: string, input: ProviderInput): Promise<unknown> {
  const body: Record<string, unknown> = {
    name: input.name.trim(),
    base_url: input.baseUrl.trim(),
    enabled: input.enabled,
  };
  if (input.apiKey !== undefined) body.api_key = input.apiKey;
  return request(system(`/model-providers/${seg(id)}`), { method: 'PATCH', body });
}

export function deleteProvider(id: string): Promise<void> {
  return request(system(`/model-providers/${seg(id)}`), { method: 'DELETE' });
}

/** 厂商那边列出的一个模型；长度对方没给时为 null */
export interface ListedModel {
  readonly name: string;
  readonly contextLength: number | null;
  readonly maxOutputTokens: number | null;
}

export interface ModelListing {
  readonly ok: boolean;
  /** 没读到时的原因 */
  readonly message: string;
  readonly models: readonly ListedModel[];
}

function parseListed(value: unknown): ListedModel | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name);
  if (!name) return undefined;
  return {
    name,
    contextLength: num(value.context_length) ?? null,
    maxOutputTokens: num(value.max_output_tokens) ?? null,
  };
}

/** 用厂商的地址和密钥现查它有哪些模型（服务端去查，密钥不经过浏览器）。 */
export async function listProviderModels(providerId: string): Promise<ModelListing> {
  const body = await request<unknown>(system(`/model-providers/${seg(providerId)}/models`));
  if (!isRecord(body)) return { ok: false, message: '返回的数据不完整', models: [] };
  return { ok: bool(body.ok), message: str(body.message) ?? '', models: listOf(body.models, parseListed) };
}

/** 对话模型的思考：开、关；null 是跟随服务默认（不补参数） */
export type Thinking = 'on' | 'off' | null;

const thinkingOf = (value: unknown): Thinking => (value === 'on' || value === 'off' ? value : null);

export interface Model {
  readonly id: string;
  readonly providerId: string;
  readonly alias: string;
  readonly name: string;
  readonly capabilities: readonly string[];
  readonly contextLength: number | null;
  /** 对话模型单次最多输出多少 token；网关据此收紧请求里的 max_tokens，空表示不限 */
  readonly maxOutputTokens: number | null;
  readonly thinking: Thinking;
  /** 页面上边想边显示思考；关了只显示「思考中」（有的模型不管怎么要求都用英文想） */
  readonly showThinking: boolean;
  readonly inputPrice: number | null;
  readonly outputPrice: number | null;
  readonly currency: string;
  readonly enabled: boolean;
}

function parseModel(value: unknown): Model | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const alias = text(value.alias);
  if (!id || !alias) return undefined;
  return {
    id,
    providerId: str(value.provider_id) ?? '',
    alias,
    name: str(value.name) ?? alias,
    capabilities: strings(value.capabilities),
    contextLength: num(value.context_length) ?? null,
    maxOutputTokens: num(value.max_output_tokens) ?? null,
    thinking: thinkingOf(value.thinking),
    showThinking: bool(value.show_thinking, true),
    inputPrice: num(value.input_price_per_mtok) ?? null,
    outputPrice: num(value.output_price_per_mtok) ?? null,
    currency: str(value.currency) ?? 'CNY',
    enabled: bool(value.enabled, true),
  };
}

export async function listModels(): Promise<readonly Model[]> {
  return listOf(await request<unknown>(system('/models')), parseModel);
}

/** 默认模型（models/defaults.py）：各用途选的模型 id，没选为 null。chat 是对话默认（宿主请求 default、新对话没选模型时用它），
 * background 是后台任务（问数 AI 起草这类批量的活）。 */
export interface ModelDefaults {
  readonly chat: string | null;
  readonly background: string | null;
  /** 此刻实际落到的模型 id（没选或选的停用了时按退路算；一个能用的对话模型都没有时为 null） */
  readonly inUse: { readonly chat: string | null; readonly background: string | null };
}

export type ModelPurpose = 'chat' | 'background';

function parseDefaults(value: unknown): ModelDefaults {
  const record = isRecord(value) ? value : {};
  const inUse = isRecord(record.in_use) ? record.in_use : {};
  return {
    chat: str(record.chat) ?? null,
    background: str(record.background) ?? null,
    inUse: { chat: str(inUse.chat) ?? null, background: str(inUse.background) ?? null },
  };
}

export async function getModelDefaults(): Promise<ModelDefaults> {
  return parseDefaults(await request<unknown>(system('/model-defaults')));
}

/** 只改这一项；null 是不选（对话默认退回自动，后台任务跟对话默认一样）。返回改完的整份。 */
export async function setModelDefault(purpose: ModelPurpose, modelId: string | null): Promise<ModelDefaults> {
  return parseDefaults(
    await request<unknown>(system('/model-defaults'), { method: 'PUT', body: { [purpose]: modelId } }),
  );
}

export interface ModelInput {
  readonly providerId: string;
  readonly alias: string;
  readonly name: string;
  readonly capabilities: readonly string[];
  readonly contextLength: number | null;
  readonly maxOutputTokens: number | null;
  readonly thinking: Thinking;
  readonly showThinking: boolean;
  readonly inputPrice: number | null;
  readonly outputPrice: number | null;
  readonly enabled: boolean;
}

export const ALIAS_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function modelBody(input: ModelInput): Record<string, unknown> {
  return {
    alias: input.alias.trim(),
    name: input.name.trim(),
    capabilities: input.capabilities,
    context_length: input.contextLength,
    max_output_tokens: input.maxOutputTokens,
    thinking: input.thinking,
    show_thinking: input.showThinking,
    input_price_per_mtok: input.inputPrice,
    output_price_per_mtok: input.outputPrice,
    enabled: input.enabled,
  };
}

export function createModel(input: ModelInput): Promise<unknown> {
  return request(system('/models'), {
    method: 'POST',
    body: { provider_id: input.providerId, ...modelBody(input) },
  });
}

export function updateModel(id: string, input: ModelInput): Promise<unknown> {
  return request(system(`/models/${seg(id)}`), { method: 'PATCH', body: modelBody(input) });
}

export function deleteModel(id: string): Promise<void> {
  return request(system(`/models/${seg(id)}`), { method: 'DELETE' });
}

export interface ProbeResult {
  readonly ok: boolean;
  readonly latencyMs: number | null;
  readonly message: string;
}

export async function testModel(id: string): Promise<ProbeResult> {
  const body = await request<unknown>(system(`/models/${seg(id)}/test`), { method: 'POST' });
  if (!isRecord(body)) return { ok: false, latencyMs: null, message: '测试结果不完整' };
  return {
    ok: bool(body.ok),
    latencyMs: num(body.latency_ms) ?? null,
    message: str(body.message) ?? '',
  };
}

// ---- 用量 ----

export type UsageGroupBy = 'user' | 'model' | 'day';

export interface UsageRow {
  readonly key: string;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cost: number;
}

function parseUsage(value: unknown): UsageRow | undefined {
  if (!isRecord(value)) return undefined;
  const key = str(value.key);
  if (key === undefined) return undefined;
  return {
    key,
    calls: num(value.calls) ?? 0,
    inputTokens: num(value.input_tokens) ?? 0,
    outputTokens: num(value.output_tokens) ?? 0,
    totalTokens: num(value.total_tokens) ?? 0,
    cost: num(value.cost) ?? 0,
  };
}

export interface UsageQuery {
  readonly start: string;
  readonly end: string;
  readonly groupBy: UsageGroupBy;
}

export async function fetchUsage(query: UsageQuery): Promise<readonly UsageRow[]> {
  const body = await request<unknown>(base('/usage'), {
    query: { start: query.start, end: query.end, group_by: query.groupBy },
  });
  return listOf(body, parseUsage);
}

export async function fetchMyUsage(query: UsageQuery): Promise<readonly UsageRow[]> {
  const body = await request<unknown>(base('/usage/me'), {
    query: { start: query.start, end: query.end, group_by: query.groupBy },
  });
  return listOf(body, parseUsage);
}
