/**
 * 侧栏一个入口下面固定的几项（插件、专家共用）：管理员给所有人固定的排前面，自己固定的在后面。最多列 5 个，多的点「更多」
 * 展开；侧栏收起时不显示。点了去哪、怎么打开由各家给。
 */
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { cx } from '../ui/cx';

const SHOWN = 5;

export interface SidebarPin {
  readonly key: string;
  readonly title: string;
  readonly icon: ReactNode;
  /** 管理员给所有人固定的 */
  readonly forAll: boolean;
  readonly active?: boolean;
  /** 有地址的是链接；没有的点了执行 onClick（例如要先建一段对话再打开界面） */
  readonly to?: string;
  readonly onClick?: () => void;
  /** 正在打开：先不能再点，免得连点建出两段对话 */
  readonly pending?: boolean;
}

function PinRow({ pin }: { readonly pin: SidebarPin }) {
  const className = cx('kw-sidebar-link', 'kw-sidebar-pin', pin.active && 'is-active');
  const content = (
    <>
      {pin.icon}
      <span className="kw-sidebar-link-label">{pin.title}</span>
    </>
  );
  return pin.to === undefined ? (
    <button type="button" className={className} disabled={pin.pending} onClick={pin.onClick}>
      {content}
    </button>
  ) : (
    <Link to={pin.to} className={className} aria-current={pin.active ? 'page' : undefined}>
      {content}
    </Link>
  );
}

export function SidebarPins({
  label,
  pins,
  collapsed,
}: {
  /** 读屏念的名字，例如「固定的插件」 */
  readonly label: string;
  readonly pins: readonly SidebarPin[];
  readonly collapsed: boolean;
}) {
  const [all, setAll] = useState(false);
  if (collapsed || pins.length === 0) return null;
  const ordered = [...pins.filter((pin) => pin.forAll), ...pins.filter((pin) => !pin.forAll)];
  return (
    <div className="kw-sidebar-pins" role="group" aria-label={label}>
      {(all ? ordered : ordered.slice(0, SHOWN)).map((pin) => (
        <PinRow key={pin.key} pin={pin} />
      ))}
      {ordered.length > SHOWN ? (
        <button
          type="button"
          className="kw-sidebar-link kw-sidebar-pin kw-sidebar-pins-more"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? '收起' : `更多（${ordered.length - SHOWN}）`}
        </button>
      ) : null}
    </div>
  );
}
