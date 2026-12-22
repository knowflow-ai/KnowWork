/**
 * 预置插件「联网搜索」的设置（server/src/knowwork_server/websearch/api.py）：一个空间一份，只给空间所有者和管理员。
 * 能选哪几家搜索服务商由服务端登记；密钥只回末四位。保存后新开、恢复的对话生效。
 */
import { request } from './http';
import { bool, isRecord, listOf, num, str } from './parse';
import { workspacePath } from './workspace';

export interface WebSearchProvider {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly keyHelp: string;
  readonly defaultBaseUrl: string;
  readonly maxResults: number;
  /** 能不能把网页读取也交给它 */
  readonly canFetch: boolean;
}

export type WebFetchMode = 'local' | 'provider';

export interface WebSearchUsage {
  readonly userId: string;
  readonly searches: number;
  readonly fetches: number;
}

export interface WebSearchSetting {
  /** 空是没选服务商：对话里不能搜索，只能读网页 */
  readonly provider: string | null;
  readonly apiKeySet: boolean;
  readonly apiKeyLast4: string | null;
  /** 空是用服务商默认的地址 */
  readonly baseUrl: string;
  readonly count: number;
  readonly sendQuestion: boolean;
  readonly fetchMode: WebFetchMode;
  readonly updatedAt: string | null;
  readonly providers: readonly WebSearchProvider[];
  readonly usageMonth: string;
  /** 本月每个人的次数（换过服务商的合在一起） */
  readonly usage: readonly WebSearchUsage[];
}

export interface WebSearchInput {
  readonly provider: string | null;
  /** undefined 保持原来的 Key，空字符串清掉，其余是新 Key */
  readonly apiKey?: string;
  readonly baseUrl: string;
  readonly count: number;
  readonly sendQuestion: boolean;
  readonly fetchMode: WebFetchMode;
}

export interface WebSearchProbe {
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs: number;
}

const path = (suffix = '') => workspacePath(`/web-search${suffix}`);

function providerOf(value: unknown): WebSearchProvider | undefined {
  if (!isRecord(value)) return undefined;
  const id = str(value.id);
  if (!id) return undefined;
  return {
    id,
    label: str(value.label) ?? id,
    description: str(value.description) ?? '',
    keyHelp: str(value.key_help) ?? '',
    defaultBaseUrl: str(value.default_base_url) ?? '',
    maxResults: num(value.max_results) ?? 10,
    canFetch: bool(value.can_fetch),
  };
}

function usageOf(value: unknown): readonly WebSearchUsage[] {
  const rows = listOf(value, (item) => {
    const userId = isRecord(item) ? str(item.user_id) : undefined;
    return isRecord(item) && userId
      ? { userId, searches: num(item.searches) ?? 0, fetches: num(item.fetches) ?? 0 }
      : undefined;
  });
  const byUser = rows.reduce<ReadonlyMap<string, WebSearchUsage>>((all, row) => {
    const before = all.get(row.userId);
    return new Map(all).set(row.userId, {
      userId: row.userId,
      searches: (before?.searches ?? 0) + row.searches,
      fetches: (before?.fetches ?? 0) + row.fetches,
    });
  }, new Map());
  return [...byUser.values()].sort((a, b) => b.searches + b.fetches - (a.searches + a.fetches));
}

function settingOf(value: unknown): WebSearchSetting {
  const r = isRecord(value) ? value : {};
  return {
    provider: str(r.provider) ?? null,
    apiKeySet: bool(r.api_key_set),
    apiKeyLast4: str(r.api_key_last4) ?? null,
    baseUrl: str(r.base_url) ?? '',
    count: num(r.count) ?? 10,
    sendQuestion: r.send_question !== false,
    fetchMode: r.fetch_mode === 'provider' ? 'provider' : 'local',
    updatedAt: str(r.updated_at) ?? null,
    providers: listOf(r.providers, providerOf),
    usageMonth: str(r.usage_month) ?? '',
    usage: usageOf(r.usage),
  };
}

export async function getWebSearch(): Promise<WebSearchSetting> {
  return settingOf(await request<unknown>(path()));
}

export async function saveWebSearch(input: WebSearchInput): Promise<WebSearchSetting> {
  const body = {
    provider: input.provider,
    base_url: input.baseUrl.trim(),
    count: input.count,
    send_question: input.sendQuestion,
    fetch_mode: input.fetchMode,
    ...(input.apiKey === undefined ? {} : { api_key: input.apiKey }),
  };
  return settingOf(await request<unknown>(path(), { method: 'PUT', body }));
}

export async function testWebSearch(
  provider: string,
  baseUrl: string,
  apiKey?: string,
): Promise<WebSearchProbe> {
  const body = await request<unknown>(path('/test'), {
    method: 'POST',
    body: { provider, base_url: baseUrl.trim(), ...(apiKey ? { api_key: apiKey } : {}) },
  });
  const r = isRecord(body) ? body : {};
  return { ok: bool(r.ok), message: str(r.message) ?? '', latencyMs: num(r.latency_ms) ?? 0 };
}

/** 服务地址：不填用服务商默认的；填了要是 http(s) 地址 */
export function validateWebSearchUrl(value: string): string | undefined {
  const url = value.trim();
  return !url || /^https?:\/\/\S+$/.test(url) ? undefined : '地址要以 http:// 或 https:// 开头';
}
