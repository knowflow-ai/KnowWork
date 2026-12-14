import type { ReactNode } from 'react';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import { NavLink, useMatch } from 'react-router';
import { cx } from '../ui/cx';

/**
 * 一个入口：展开时图标加名字；收起时只有图标，名字放在悬停提示里（读屏照样念名字）。
 * 选中样式自己算成字符串：提示组件经 Radix Slot 合并 className 时按字符串拼接，NavLink 的函数式 className
 * 会被拼成一段函数源码，入口的样式全丢（收起后挤成一团，2026-10-23 实测）。
 */
export function Entry({
  to,
  end = false,
  icon,
  label,
  collapsed,
}: {
  readonly to: string;
  readonly end?: boolean;
  readonly icon: ReactNode;
  readonly label: string;
  readonly collapsed: boolean;
}) {
  const active = useMatch({ path: to, end }) !== null;
  const link = (
    <NavLink
      to={to}
      end={end}
      className={cx('kw-sidebar-link', active && 'is-active')}
      aria-label={collapsed ? label : undefined}
    >
      {icon}
      {collapsed ? null : <span>{label}</span>}
    </NavLink>
  );
  return collapsed ? (
    <Tooltip content={label} side="right" compact>
      {link}
    </Tooltip>
  ) : (
    link
  );
}
