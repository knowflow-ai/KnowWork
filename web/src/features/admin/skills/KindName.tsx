/**
 * 技能列表里的名字：扩展登记的、带类型名的那种技能（skills/kinds.py 的 label）写给人看的名字，后面标类型；
 * 普通技能照旧写技能名。待审核、企业页签共用。
 */
import { Badge } from '@openai/apps-sdk-ui/components/Badge';

export function KindName({
  name,
  title,
  kindLabel,
}: {
  readonly name: string;
  readonly title?: string;
  readonly kindLabel?: string;
}) {
  return (
    <span className="kw-labeled">
      <span>{title || name}</span>
      {kindLabel ? (
        <Badge color="secondary" variant="soft" size="sm">
          {kindLabel}
        </Badge>
      ) : null}
    </span>
  );
}
