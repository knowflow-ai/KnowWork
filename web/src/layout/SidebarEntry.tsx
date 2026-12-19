import type { ReactNode } from 'react';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import { NavLink, useMatch } from 'react-router';
import { ShortcutKeys } from '../official/primitives';
import { cx } from '../ui/cx';
import { shortcutText } from '../ui/platform';

/**
 * 一个入口：展开时图标加名字；收起时只有图标，名字放在悬停提示里（读屏照样念名字）。
 * 选中样式自己算成字符串：提示组件经 Radix Slot 合并 className 时按字符串拼接，NavLink 的函数式 className
 * 会被拼成一段函数源码，入口的样式全丢（收起后挤成一团，2026-10-23 实测）。
 * 带快捷键的入口（新对话）照官方「新会话」按钮：展开时键位放在右边，悬停或键盘聚焦才显示（样式在 shell.css）；
 * 收起时键位跟名字一起放进悬停提示。
 */
export function Entry({
  to,
  end = false,
  icon,
  label,
  collapsed,
  shortcut,
  modalAutofocus = false,
}: {
  readonly to: string;
  readonly end?: boolean;
  readonly icon: ReactNode;
  readonly label: string;
  readonly collapsed: boolean;
  /** 键位（一个键一格）与读屏念的写法 */
  readonly shortcut?: { readonly keys: readonly string[]; readonly aria: string };
  /** 抽屉打开时焦点先落在这里（官方 useModalLayer 认的 data-modal-autofocus） */
  readonly modalAutofocus?: boolean;
}) {
  const active = useMatch({ path: to, end }) !== null;
  const link = (
    <NavLink
      to={to}
      end={end}
      className={cx('kw-sidebar-link', active && 'is-active')}
      aria-label={collapsed ? label : undefined}
      aria-keyshortcuts={shortcut?.aria}
      data-modal-autofocus={modalAutofocus || undefined}
    >
      {icon}
      {collapsed ? null : <span className="kw-sidebar-link-label">{label}</span>}
      {shortcut && !collapsed ? (
        <span className="kw-sidebar-shortcut" aria-hidden="true">
          <ShortcutKeys keys={shortcut.keys} />
        </span>
      ) : null}
    </NavLink>
  );
  return collapsed ? (
    <Tooltip content={shortcut ? `${label}（${shortcutText(shortcut.keys)}）` : label} side="right" compact>
      {link}
    </Tooltip>
  ) : (
    link
  );
}
