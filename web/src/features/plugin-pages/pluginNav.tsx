/** 插件登记的左栏入口，写成左栏菜单项的样子：和技能、知识库这些排在一起，顺序和显隐同归「侧栏菜单」管。 */
import { useMemo } from 'react';
import type { NavItem } from '../../layout/nav';
import { PluginPlace } from './PluginPlace';
import { pluginPath, usePluginPages } from './store';

const ICON = { size: 18, active: false };

export function usePluginNav(): readonly NavItem[] {
  const menus = usePluginPages((s) => s.menus);
  return useMemo(
    () =>
      menus.map(({ id, label }) => ({
        to: pluginPath(id),
        label,
        icon: (
          <span className="kw-plugin-menu-icon" aria-hidden="true">
            <PluginPlace slot="sidebar.panellist" entryKey={id} given={ICON} />
          </span>
        ),
        note: '来自插件，装了的人才看得到',
      })),
    [menus],
  );
}
