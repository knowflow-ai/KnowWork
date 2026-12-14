/**
 * 审计导出 CSV：按页面当前的筛选取完（最多 MAX_EXPORT 条），一行一条，人看的那句话和原始字段都带上，
 * 交给内审或合规时不用再对照动作代码。开头加 BOM，Excel 直接打开不乱码。
 */
import type { AuditEntry } from '../../../api/audit';
import { formatDateTime } from '../../../utils/format';
import { actorTypeLabel, categoryLabel, RESULT_BADGE } from './labels';
import { auditSentence } from './sentence';

export const MAX_EXPORT = 10_000;
const BOM = '\uFEFF';

const HEADER = [
  '时间',
  '操作者',
  '操作者类型',
  '做了什么',
  '类别',
  '结果',
  '来源 IP',
  '动作',
  '对象类型',
  '对象编号',
  '对话编号',
];

/** 逗号、引号、换行要包引号；= + - @ 开头的格子前面垫一个单引号，免得表格软件当公式执行 */
function cell(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function auditCsv(rows: readonly AuditEntry[], actorName: (entry: AuditEntry) => string): string {
  const lines = rows.map((e) =>
    [
      formatDateTime(e.occurredAt),
      actorName(e),
      actorTypeLabel(e.actorType),
      auditSentence(e),
      categoryLabel(e.category),
      RESULT_BADGE[e.result]?.text ?? e.result,
      e.ip ?? '',
      e.action,
      e.resourceType ?? '',
      e.resourceId ?? '',
      e.sessionId ?? '',
    ]
      .map(cell)
      .join(','),
  );
  return `${BOM}${[HEADER.join(','), ...lines].join('\r\n')}\r\n`;
}
