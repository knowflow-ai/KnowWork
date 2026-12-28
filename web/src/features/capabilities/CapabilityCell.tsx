/**
 * 插件、技能的管理表格里名字那一格：图标块、名字（点开详情，同员工端的卡片）、右边灰色的附注、下面一行说明。
 * 图标块和员工端卡片同一个图形和颜色，两边对得上。
 */
import type { ReactNode } from 'react';
import type { IdentityHue } from '../../ui/identity';
import { IdentityMark } from '../../ui/IdentityMark';

export function CapabilityCell({
  title,
  mark,
  hue,
  facts,
  description,
  note,
  onOpen,
}: {
  readonly title: string;
  /** 图标块里的图形和颜色：不给就是名字的第一个字、按名字取色 */
  readonly mark?: ReactNode;
  readonly hue?: IdentityHue;
  /** 来源、分类、版本这类附注；空的不显示 */
  readonly facts: readonly (string | undefined)[];
  readonly description: string;
  /** 试装结果、处理结果 */
  readonly note?: ReactNode;
  /** 打开详情；没有详情的不给，名字就点不了 */
  readonly onOpen?: () => void;
}) {
  return (
    <div className="flex items-start gap-3">
      <IdentityMark name={title} hue={hue} className="kw-plugin-mark">
        {mark}
      </IdentityMark>
      <div className="kw-plugin-name">
        <span className="flex flex-wrap items-baseline gap-x-2">
          {onOpen ? (
            <button type="button" className="kw-plugin-title" onClick={onOpen}>
              {title}
            </button>
          ) : (
            <span className="font-medium">{title}</span>
          )}
          <span className="kw-secondary">{facts.filter(Boolean).join(' · ')}</span>
        </span>
        {description ? (
          <span className="kw-secondary kw-plugin-desc" title={description}>
            {description}
          </span>
        ) : null}
        {note}
      </div>
    </div>
  );
}
