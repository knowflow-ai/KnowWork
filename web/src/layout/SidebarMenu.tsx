/**
 * 左栏「新对话」下面的菜单：按空间设置分成直接显示的和收进「更多」的（设置在管理后台「侧栏菜单」）。
 * 菜单下面固定的几项（插件、专家）跟着所在的菜单走，收进「更多」就在「更多」里。
 */
import { Fragment, useState } from 'react';
import { DotsHorizontal } from '@openai/apps-sdk-ui/components/Icon';
import { Popover } from '@openai/apps-sdk-ui/components/Popover';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import { matchPath, useLocation } from 'react-router';
import { usePluginNav } from '../features/plugin-pages/pluginNav';
import { useMySchedules } from '../features/schedules/queries';
import { useSidebar } from '../stores/sidebar';
import { cx } from '../ui/cx';
import { appNav, SCHEDULES_PATH } from './appNav';
import { useMenuSetting } from './menuSetting';
import { arrangeMenu, fixedLabel } from './menu';
import type { NavItem } from './nav';
import { Entry } from './SidebarEntry';

function Entries({ items, collapsed }: { readonly items: readonly NavItem[]; readonly collapsed: boolean }) {
  return items.map(({ to, end, icon, label, Sub }) => (
    <Fragment key={to}>
      <Entry to={to} end={end} icon={icon} label={label} collapsed={collapsed} />
      {Sub ? <Sub collapsed={collapsed} /> : null}
    </Fragment>
  ));
}

/** 「更多」：点开列在旁边；正开着里面的页面时选中。点了里面的去了别的页面就收起 */
function More({
  items,
  collapsed,
  label,
}: {
  readonly items: readonly NavItem[];
  readonly collapsed: boolean;
  readonly label: string;
}) {
  const { key, pathname } = useLocation();
  const narrow = useSidebar((s) => s.narrow); // 手机上抽屉旁边放不下，列在下面
  // 记的是在哪次跳转时打开的：跳走以后对不上，自然就关了
  const [openedAt, setOpenedAt] = useState<string>();
  const active = items.some(({ to, end = false }) => matchPath({ path: to, end }, pathname) !== null);
  const button = (
    <button
      type="button"
      className={cx('kw-sidebar-link', active && 'is-active')}
      aria-label={collapsed ? label : undefined}
    >
      <DotsHorizontal />
      {collapsed ? null : <span className="kw-sidebar-link-label">{label}</span>}
    </button>
  );
  const trigger = <Popover.Trigger>{button}</Popover.Trigger>;
  return (
    <Popover open={openedAt === key} onOpenChange={(open) => setOpenedAt(open ? key : undefined)}>
      {collapsed ? (
        <Tooltip content={label} side="right" compact>
          {trigger}
        </Tooltip>
      ) : (
        trigger
      )}
      <Popover.Content width={200} minWidth={200} side={narrow ? 'bottom' : 'right'} align="start">
        <div className="kw-sidebar-more" role="group" aria-label={`${label}菜单`}>
          <Entries items={items} collapsed={false} />
        </div>
      </Popover.Content>
    </Popover>
  );
}

export function SidebarMenu({ collapsed }: { readonly collapsed: boolean }) {
  const setting = useMenuSetting();
  const schedules = useMySchedules();
  const pluginNav = usePluginNav();
  const { pathname } = useLocation();
  // 设置到之前先空着，免得先按默认的列出来、再跳成设置的样子；取不到（例如连着旧版服务）就按默认的
  if (setting.isPending) return null;
  // 定时任务：建过任务的人才有这一项；正在看这一页时也留着
  const hasSchedules = pathname === SCHEDULES_PATH || !!schedules.data?.length;
  const items = [...appNav(), ...pluginNav].filter((item) => item.to !== SCHEDULES_PATH || hasSchedules);
  const { main, more } = arrangeMenu(items, setting.data ?? null);
  return (
    <>
      <Entries items={main} collapsed={collapsed} />
      {more.length > 0 ? (
        <More items={more} collapsed={collapsed} label={fixedLabel(setting.data ?? null, '@more')} />
      ) : null}
    </>
  );
}
