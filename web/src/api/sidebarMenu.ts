/** 左栏菜单的空间设置（server/src/knowwork_server/sidebar_menu/api.py）：成员读，空间管理员改。 */
import { request, seg } from './http';
import { isRecord, listOf, str } from './parse';
import { workspacePath } from './workspace';

/** main 直接显示，more 收进「更多」，hidden 不显示 */
export type MenuPlace = 'main' | 'more' | 'hidden';

export interface MenuItemSetting {
  /** 菜单的站内地址，或固定入口的编号 */
  readonly key: string;
  readonly place: MenuPlace;
  readonly label?: string;
}

/** 按顺序的一份设置；null 是没设过，按产品自带的样子 */
export type MenuSetting = readonly MenuItemSetting[] | null;

const isPlace = (value: unknown): value is MenuPlace =>
  value === 'main' || value === 'more' || value === 'hidden';

function itemOf(value: unknown): MenuItemSetting | undefined {
  if (!isRecord(value)) return undefined;
  const key = str(value.key);
  const label = str(value.label)?.trim();
  return key && isPlace(value.place) ? { key, place: value.place, ...(label ? { label } : {}) } : undefined;
}

export async function getMenuSetting(): Promise<MenuSetting> {
  const body = await request<unknown>(workspacePath('/menu'));
  return isRecord(body) && Array.isArray(body.items) ? listOf(body.items, itemOf) : null;
}

/** 保存；null 是恢复默认 */
export async function saveMenuSetting(workspaceId: string, setting: MenuSetting): Promise<void> {
  // 排队中的保存可能在切换空间以后才发出，始终用编辑时的空间。
  const path = `/api/workspaces/${seg(workspaceId)}/menu`;
  if (setting === null) await request<unknown>(path, { method: 'DELETE' });
  else await request<unknown>(path, { method: 'PUT', body: { items: setting } });
}
