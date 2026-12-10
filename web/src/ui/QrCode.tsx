/**
 * 一个链接画成能扫的二维码（SVG）。照 DSH 官方机器人页的二维码（@deepseek-ai/dsh-client-ui-im-connector 0.2.3-alpha.4 的
 * src/client/QrCode.tsx），同样用 uqr 编码；四周按二维码规范留 4 格白边。
 */
import { useMemo } from 'react';
import { encode } from 'uqr';

const QUIET_ZONE = 4;

export function QrCode({
  value,
  label,
  size = 180,
}: {
  readonly value: string;
  readonly label: string;
  readonly size?: number;
}) {
  const { modules, path } = useMemo(() => {
    const code = encode(value);
    const parts: string[] = [];
    code.data.forEach((row, y) => {
      row.forEach((dark, x) => {
        if (dark) parts.push(`M${x + QUIET_ZONE} ${y + QUIET_ZONE}h1v1h-1z`);
      });
    });
    return { modules: code.size + QUIET_ZONE * 2, path: parts.join('') };
  }, [value]);
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${modules} ${modules}`}
      shapeRendering="crispEdges"
    >
      <rect width={modules} height={modules} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
