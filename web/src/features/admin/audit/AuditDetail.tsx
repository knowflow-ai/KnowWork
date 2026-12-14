/** 一条审计的原始记录（右侧抽屉）：标题是那句话，下面列动作代码、对象编号、所在对话、来源 IP 这些原始字段，
 * 再加上这条记下的详情（敏感词拦截的方向、命中词等）。 */
import type { AuditEntry } from '../../../api/audit';
import { formatDateTime } from '../../../utils/format';
import { DescriptionList } from '../../../ui/DescriptionList';
import { Sheet } from '../../../ui/Sheet';
import { actorTypeLabel, categoryLabel, detailLines, RESULT_BADGE } from './labels';
import { auditSentence } from './sentence';

export function AuditDetail({
  entry,
  actorName,
  onClose,
}: {
  readonly entry: AuditEntry;
  readonly actorName: string;
  readonly onClose: () => void;
}) {
  const result = RESULT_BADGE[entry.result]?.text ?? entry.result;
  const resource = entry.resourceType
    ? `${entry.resourceType}${entry.resourceId ? `：${entry.resourceId}` : ''}`
    : '—';
  const status = entry.statusCode ? `${result}（${entry.statusCode}）` : result;
  return (
    <Sheet title={auditSentence(entry)} width={520} onClose={onClose}>
      <DescriptionList
        items={[
          { label: '时间', value: formatDateTime(entry.occurredAt) },
          { label: '操作者', value: `${actorName}（${actorTypeLabel(entry.actorType)}）` },
          { label: '类别', value: categoryLabel(entry.category) },
          { label: '结果', value: status },
          { label: '动作', value: entry.action },
          { label: '对象', value: resource },
          ...(entry.sessionId ? [{ label: '对话', value: entry.sessionId }] : []),
          { label: '来源 IP', value: entry.ip ?? '—' },
          ...detailLines(entry.action, entry.detail).map((line) => ({
            ...line,
            key: `detail-${line.label}`,
          })),
        ]}
      />
    </Sheet>
  );
}
