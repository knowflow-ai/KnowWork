/**
 * 左栏菜单怎么排：产品里有的菜单套上空间设置（api/sidebarMenu.ts）。左栏、设置页、预览都用这里的，不各排各的。
 *
 * 设置里可能有这会儿没有的菜单（模块停用了）：显示时跳过，但留在设置里，启用后回到原位；
 * 菜单里可能有设置里没提到的（升级新增的）：排在左栏最后。
 */
import type { MenuItemSetting, MenuPlace, MenuSetting } from '../api/sidebarMenu';

export type Arranged<T> = Readonly<Record<MenuPlace, readonly T[]>>;

/** 补全：设置里没提到的菜单接在最后、放左栏 */
export function completeMenu(keys: readonly string[], setting: MenuSetting): readonly MenuItemSetting[] {
  const saved = setting ?? [];
  const known = new Set(saved.map((item) => item.key));
  return [...saved, ...keys.filter((key) => !known.has(key)).map((key) => ({ key, place: 'main' as const }))];
}

export function arrangeMenu<T extends { readonly to: string }>(
  items: readonly T[],
  setting: MenuSetting,
): Arranged<T> {
  const byKey = new Map(items.map((item) => [item.to, item]));
  const order = completeMenu([...byKey.keys()], setting);
  const at = (place: MenuPlace) =>
    order.flatMap((entry) => {
      const item = entry.place === place ? byKey.get(entry.key) : undefined;
      return item ? [item] : [];
    });
  return { main: at('main'), more: at('more'), hidden: at('hidden') };
}

/** 把一个菜单放到某一段：before 给了就排在它前面，不给就是这一段的最后 */
export function moveMenu(
  order: readonly MenuItemSetting[],
  key: string,
  place: MenuPlace,
  before?: string,
): readonly MenuItemSetting[] {
  if (key === before) return order;
  const rest = order.filter((item) => item.key !== key);
  const found = before === undefined ? -1 : rest.findIndex((item) => item.key === before);
  const at = found >= 0 ? found : rest.length;
  return [...rest.slice(0, at), { key, place }, ...rest.slice(at)];
}
