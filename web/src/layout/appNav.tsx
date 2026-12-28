/** 使用端左栏有哪些菜单（「新对话」固定在最上面，不在里面），按产品自带的顺序；空间怎么排见 menu.ts。 */
import { Bolt, Clock, Plugin } from '@openai/apps-sdk-ui/components/Icon';
import { useQuery } from '@tanstack/react-query';
import { getMenuSetting } from '../api/sidebarMenu';
import { PinnedPlugins } from '../features/plugins/PinnedPlugins';
import { slotItems } from '../slots/registry';
import { currentWorkspaceId } from '../stores/workspace';
import type { NavItem } from './nav';

export const SCHEDULES_PATH = '/schedules';

export function appNav(): readonly NavItem[] {
  return [
    { to: '/skills', label: '技能', icon: <Bolt /> },
    // 插件和技能并列，图标同管理后台的「插件」
    { to: '/plugins', label: '插件', icon: <Plugin />, Sub: PinnedPlugins },
    ...slotItems('app.nav'),
    { to: SCHEDULES_PATH, label: '定时任务', icon: <Clock />, note: '建过定时任务的人才看得到' },
  ];
}

export const menuSettingKey = () => ['sidebar-menu', currentWorkspaceId()] as const;

export const useMenuSetting = () =>
  useQuery({ queryKey: menuSettingKey(), queryFn: getMenuSetting, staleTime: 60_000, retry: false });
