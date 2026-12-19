/** 审计日志查询（server/src/knowwork_server/audit/api.py），只有空间 owner/admin 能看。 */
import { request } from './http';
import { isRecord, listOf, num, str, text } from './parse';
import { workspacePath } from './workspace';

export type ActorType = 'human' | 'agent' | 'system';
export type AuditResult = 'success' | 'denied' | 'failed';

/** 类别（服务端 audit/categories.py 归的类）；internal 是读取、同步这类内部调用，页面默认不列 */
export type AuditCategory = 'login' | 'permission' | 'config' | 'data' | 'tool' | 'internal';

export interface AuditEntry {
  readonly id: string;
  readonly occurredAt: string;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly action: string;
  readonly resourceType: string | null;
  readonly resourceId: string | null;
  /** 对象的名字（对话标题、成员、部门……），取不到为空 */
  readonly resourceName: string | null;
  readonly sessionId: string | null;
  /** 所在对话的标题，取不到为空 */
  readonly sessionTitle: string | null;
  /** 接口文档里这个接口的中文标题（没登记动作名的写接口靠它写句子），工具调用等不是经接口的为空 */
  readonly operation: string | null;
  readonly category: string;
  readonly result: string;
  readonly statusCode: number | null;
  readonly ip: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface AuditFilter {
  readonly actorType?: ActorType;
  readonly result?: AuditResult;
  /** 不给就是全部（不含内部调用） */
  readonly category?: AuditCategory;
  /** 最近几天；不给就是保留期内的全部 */
  readonly days?: number;
}

function parseEntry(value: unknown): AuditEntry | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const action = text(value.action);
  if (!id || !action) return undefined;
  return {
    id,
    occurredAt: str(value.occurredAt) ?? '',
    actorType: str(value.actorType) ?? 'system',
    actorId: text(value.actorId) ?? null,
    action,
    resourceType: text(value.resourceType) ?? null,
    resourceId: text(value.resourceId) ?? null,
    resourceName: text(value.resourceName) ?? null,
    sessionId: text(value.sessionId) ?? null,
    sessionTitle: text(value.sessionTitle) ?? null,
    operation: text(value.operation) ?? null,
    category: str(value.category) ?? 'config',
    result: str(value.result) ?? '',
    statusCode: num(value.statusCode) ?? null,
    ip: text(value.ip) ?? null,
    detail: isRecord(value.detail) ? value.detail : {},
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AuditPage {
  readonly items: readonly AuditEntry[];
  readonly next: string | null;
}

/** 查一页。时间段在发请求时才按当下往前推（渲染时不读时钟） */
export async function listAuditLogs(
  filter: AuditFilter,
  cursor?: string | null,
  limit = 50,
): Promise<AuditPage> {
  const body = await request<unknown>(workspacePath('/audit-logs'), {
    query: {
      actorType: filter.actorType,
      result: filter.result,
      category: filter.category,
      hideInternal: filter.category === 'internal' ? undefined : true,
      since: filter.days ? new Date(Date.now() - filter.days * DAY_MS).toISOString() : undefined,
      limit,
      cursor: cursor ?? undefined,
    },
  });
  const record = isRecord(body) ? body : {};
  return { items: listOf(record.items, parseEntry), next: text(record.next) ?? null };
}

/** 导出用：按同样的条件一页页取完，最多 max 条（服务端每页最多 200） */
export async function listAllAuditLogs(filter: AuditFilter, max: number): Promise<readonly AuditEntry[]> {
  let rows: readonly AuditEntry[] = [];
  let cursor: string | null = null;
  do {
    const page: AuditPage = await listAuditLogs(filter, cursor, 200);
    rows = [...rows, ...page.items];
    cursor = page.next;
  } while (cursor && rows.length < max);
  return rows.slice(0, max);
}
