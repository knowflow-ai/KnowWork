/**
 * 识别色的图标块（ui/identity.ts）：方块（技能、插件卡片）或圆形（头像），浅色底 + 同色深一档的图形或首字。
 * 不给 children 就放名字的第一个字（英文转大写）；不给 hue 就按名字取色。尺寸由调用方的 className 定。
 */
import type { ReactNode } from 'react';
import { cx } from './cx';
import { hueOf, type IdentityHue } from './identity';

export function initialOf(name: string): string {
  return (Array.from(name.trim())[0] ?? '?').toUpperCase();
}

export function IdentityMark({
  name,
  hue,
  round = false,
  className,
  children,
}: {
  readonly name: string;
  readonly hue?: IdentityHue;
  /** 头像用圆形 */
  readonly round?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return (
    <span
      className={cx('kw-id-mark', `is-${hue ?? hueOf(name)}`, round && 'is-round', className)}
      aria-hidden="true"
    >
      {children ?? initialOf(name)}
    </span>
  );
}
