/** 插件页的查询键：预置插件的档、上传的插件（空间插件、成员安装的、管控开关）。 */
import { useQuery } from '@tanstack/react-query';
import { listWorkspaceUploads, type UploadedPlugin } from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';

/** 成员自己开关插件的地方：主菜单的插件页 */
export const MY_PLUGINS = '/plugins';

export const builtinKey = (workspaceId: string) => ['admin', 'plugins', workspaceId] as const;
export const uploadsKey = (workspaceId: string) => ['admin', 'plugins', workspaceId, 'uploads'] as const;
export const myBuiltinKey = (workspaceId: string) => ['me', 'plugins', workspaceId] as const;
export const myUploadsKey = (workspaceId: string) => ['me', 'plugins', workspaceId, 'uploads'] as const;
export const uploadDetailKey = (workspaceId: string, id: string, admin: boolean) =>
  ['plugins', workspaceId, 'uploads', id, 'detail', admin ? 'admin' : 'me'] as const;

/** 成员提交上来、等管理员转成空间插件的个数 */
export const pendingOf = (memberPlugins: readonly Pick<UploadedPlugin, 'submitted'>[] | undefined) =>
  (memberPlugins ?? []).filter((plugin) => plugin.submitted).length;

/**
 * 管理菜单「插件」上的待处理数（使用端给管理员的提醒也用它）：和插件页同一个查询（同一个键），页面上转完、退回了，
 * 这里跟着变。refetchInterval：开着页面时隔多久再取
 */
export const usePendingPlugins = (enabled = true, refetchInterval?: number) =>
  useQuery({
    queryKey: uploadsKey(currentWorkspaceId()),
    queryFn: listWorkspaceUploads,
    enabled,
    refetchInterval,
    select: (data) => pendingOf(data.memberPlugins),
  });
