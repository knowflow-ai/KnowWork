/**
 * 能力卡片：技能页、插件页、扩展的专家页共用（照 ChatGPT 应用目录的卡片网格；2026-12-12 设计稿把三种卡片统一成这一套）。
 * 细边框、圆角 12、不加投影：
 * - 头部：首字方块或图标、名字（给了 onOpen 时名字能点，打开详情）、一行灰字（来源、界面、版本），右上角放开关；
 *   方块有识别色（ui/IdentityMark，按名字取色，内置技能由调用方按用途给，2026-12-11 用户看设计稿定：原来全是同一个
 *   灰底，一屏卡片看着一样），卡片其余部分仍是单色；
 * - 中间两行说明，多的截掉；有要单独说的（试装没通过的原因）放一块浅灰底；
 * - 底部左边是状态文字（使用端的状态只写文字、不上色，界面规范 3.3），右边是操作按钮。
 * 网格按宽度自适应列数（每列至少 300），窄屏一列；分组用 CapabilitySection（标题加个数）。
 */
import type { ReactNode } from 'react';
import { IdentityMark } from './IdentityMark';
import type { IdentityHue } from './identity';

export function CapabilitySection({
  title,
  count,
  note,
  children,
}: {
  readonly title: string;
  readonly count: number;
  /** 标题下面一行灰字（这一组是什么、怎么管） */
  readonly note?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="kw-cap-section" aria-label={title}>
      <h2>
        {title}
        <span className="kw-cap-section-count">{count}</span>
      </h2>
      {note ? <p className="kw-cap-section-note">{note}</p> : null}
      {children}
    </section>
  );
}

export function CapabilityGrid({ children }: { readonly children: ReactNode }) {
  return <div className="kw-cap-grid">{children}</div>;
}

interface Props {
  readonly title: string;
  /** 左上角方块里放的：不给就用名字的第一个字 */
  readonly mark?: ReactNode;
  /** 方块的识别色：不给就按名字取 */
  readonly hue?: IdentityHue;
  /** 圆形头像（专家）；默认圆角方块 */
  readonly round?: boolean;
  readonly meta?: ReactNode;
  readonly description?: string;
  /** 右上角（开关） */
  readonly corner?: ReactNode;
  /** 说明下面单独一块要说的（例如试装没通过的原因） */
  readonly note?: ReactNode;
  readonly status?: ReactNode;
  readonly actions?: ReactNode;
  /** 点名字打开详情 */
  readonly onOpen?: () => void;
}

export function CapabilityCard({
  title,
  mark,
  hue,
  round = false,
  meta,
  description,
  corner,
  note,
  status,
  actions,
  onOpen,
}: Props) {
  return (
    <article className="kw-cap-card" aria-label={title}>
      <div className="kw-cap-card-head">
        <IdentityMark name={title} hue={hue} round={round} className="kw-cap-card-mark">
          {mark}
        </IdentityMark>
        <div className="kw-cap-card-titles">
          {onOpen ? (
            <button type="button" className="kw-cap-card-name" onClick={onOpen}>
              {title}
            </button>
          ) : (
            <span className="kw-cap-card-name">{title}</span>
          )}
          {meta ? <div className="kw-cap-card-meta">{meta}</div> : null}
        </div>
        {corner}
      </div>
      {description ? <p className="kw-cap-card-desc">{description}</p> : null}
      {note ? <div className="kw-cap-card-note">{note}</div> : null}
      {status || actions ? (
        <div className="kw-cap-card-foot">
          <span className="kw-cap-card-status">{status}</span>
          {actions}
        </div>
      ) : null}
    </article>
  );
}
