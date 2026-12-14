/** 授权页里「类型 + 名称」的写法（授权对象、资源都用）：类型是灰色小标签，可带资源图标与浅色说明。 */
import { Badge } from '@openai/apps-sdk-ui/components/Badge';
import type { ReactNode } from 'react';

/** 类型用灰色小标签，名称跟在后面；note 是名称后面的浅色说明（例如资源已失效）。 */
export function Labeled({
  kind,
  name,
  icon,
  note,
  title,
}: {
  readonly kind: string;
  readonly name: string;
  readonly icon?: ReactNode;
  readonly note?: string;
  readonly title?: string;
}) {
  return (
    <span className="kw-labeled">
      <Badge color="secondary" variant="soft" size="sm">
        {kind}
      </Badge>
      {icon ? (
        <span className="kw-labeled-icon" aria-hidden>
          {icon}
        </span>
      ) : null}
      <span title={title}>{name}</span>
      {note ? (
        <span className="kw-secondary" title={title}>
          {note}
        </span>
      ) : null}
    </span>
  );
}
