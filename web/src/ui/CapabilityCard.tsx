/**
 * 能力卡片：技能页、插件页共用（照 ChatGPT 应用目录的卡片网格）。细边框、圆角 12、不加投影，单色：
 * - 头部：首字方块或图标、名字（给了 onOpen 时名字能点，打开详情）、一行灰字（来源、界面、版本），右上角放开关；
 * - 中间两行说明，多的截掉；有要单独说的（试装没通过的原因）放一块浅灰底；
 * - 底部左边是状态文字（使用端的状态只写文字、不上色，界面规范 3.3），右边是操作按钮。
 * 网格按宽度自适应列数（每列至少 300），窄屏一列；分组用 CapabilitySection（标题加个数）。
 */
import type { ReactNode } from 'react';

export function CapabilitySection({
  title,
  count,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly children: ReactNode;
}) {
  return (
    <section className="kw-cap-section" aria-label={title}>
      <h2>
        {title}
        <span className="kw-cap-section-count">{count}</span>
      </h2>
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
        <span className="kw-cap-card-mark" aria-hidden="true">
          {mark ?? Array.from(title.trim())[0] ?? '?'}
        </span>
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
