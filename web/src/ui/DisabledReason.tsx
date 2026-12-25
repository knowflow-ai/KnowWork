/** 灰着的按钮说明为什么不能点：悬停显示原因。停用的按钮不触发悬停，所以外面包一层；reason 为空就只渲染按钮。 */
import type { ReactNode } from 'react';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';

export function DisabledReason({
  reason,
  children,
}: {
  readonly reason: string | null;
  readonly children: ReactNode;
}) {
  if (!reason) return children;
  return (
    <Tooltip content={reason} compact>
      <span className="inline-flex">{children}</span>
    </Tooltip>
  );
}
