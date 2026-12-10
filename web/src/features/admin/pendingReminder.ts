/**
 * 使用端提醒管理员：成员提交上来、等他处理的技能和插件一共几个，点「管理后台」直接到有待处理的那一页。
 * 没有站内通知中心，提醒放在界面上（同配额的提醒）。和后台侧栏的待办数是同一组查询，后台里处理完这里跟着变；
 * 开着页面时每 5 分钟再取一次（页面在后台时不取），成员刚提交的过一会儿就能看到。
 */
import { usePendingPlugins } from './plugins/queries';
import { usePendingSubmissions } from './skills/queries';

const REFRESH_MS = 5 * 60 * 1000;

export interface AdminPending {
  readonly count: number;
  /** 点「管理后台」去哪：有待审的技能先去技能页，否则有待处理的插件去插件页，都没有去后台首页 */
  readonly to: string;
}

export function useAdminPending(enabled: boolean): AdminPending {
  const skills = usePendingSubmissions(enabled, REFRESH_MS).data?.length ?? 0;
  const plugins = usePendingPlugins(enabled, REFRESH_MS).data ?? 0;
  const to = skills > 0 ? '/admin/skills?tab=pending' : plugins > 0 ? '/admin/plugins?tab=members' : '/admin';
  return { count: enabled ? skills + plugins : 0, to };
}
