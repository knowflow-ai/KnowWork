/**
 * 侧栏「插件」下面固定的插件：点了和卡片上的「使用」一样。只列这会儿在这里用得了的：没装、停用、被禁用、只能在桌面端用的
 * 不列（固定还记着，能用了就回来）。
 */
import { useLocation } from 'react-router';
import { SidebarPins, type SidebarPin } from '../../layout/SidebarPins';
import { IdentityMark } from '../../ui/IdentityMark';
import { usePluginRows, type PluginRow } from './rows';
import { useRowUse } from './usePluginActions';

export function PinnedPlugins({ collapsed }: { readonly collapsed: boolean }) {
  const { rows } = usePluginRows({ inSidebar: true });
  const { actionOf } = useRowUse();
  const location = useLocation();
  const here = `${location.pathname}${location.search}`;
  const pins = rows.flatMap((row: PluginRow): readonly SidebarPin[] => {
    const use = row.pinned && row.installed && !row.menuPosition ? actionOf(row) : undefined;
    if (!use) return [];
    return [
      {
        key: row.id,
        title: row.title,
        icon: <IdentityMark name={row.title} className="kw-sidebar-pin-mark" />,
        forAll: row.pinnedForAll,
        ...(use.page
          ? { to: use.page, active: here === use.page }
          : { onClick: use.run, pending: use.pending }),
      },
    ];
  });
  return <SidebarPins label="固定的插件" pins={pins} collapsed={collapsed} />;
}
