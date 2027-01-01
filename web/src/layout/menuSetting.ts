import { useQuery } from '@tanstack/react-query';
import { getMenuSetting } from '../api/sidebarMenu';
import { currentWorkspaceId } from '../stores/workspace';

export const menuSettingKey = () => ['sidebar-menu', currentWorkspaceId()] as const;

export const useMenuSetting = (enabled = true) =>
  useQuery({ enabled, queryKey: menuSettingKey(), queryFn: getMenuSetting, staleTime: 60_000, retry: false });
