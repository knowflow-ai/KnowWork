/**
 * 左栏菜单怎么排：产品里有的菜单套上空间设置（api/sidebarMenu.ts）。左栏、设置页、预览都用这里的，不各排各的。
 *
 * 设置里可能有这会儿没有的菜单（模块停用了）：显示时跳过，但留在设置里，启用后回到原位；
 * 未配置的新菜单按各自的默认位置追加。
 */
import type { MenuItemSetting, MenuPlace, MenuSetting } from '../api/sidebarMenu';

type MenuSource = { readonly to: string; readonly defaultHidden?: boolean };
type MenuKeys = readonly (string | MenuSource)[];

export type Arranged<T> = Readonly<Record<MenuPlace, readonly T[]>>;

export const FIXED_LABELS = { '@new-chat': '新对话', '@more': '更多' } as const;

export function fixedLabel(setting: MenuSetting, key: keyof typeof FIXED_LABELS): string {
  return setting?.find((item) => item.key === key)?.label ?? FIXED_LABELS[key];
}

/** 普通入口保留排序和位置，固定入口只在改过名时存。 */
export function renameMenu(setting: MenuSetting, keys: MenuKeys, key: string, label?: string): MenuSetting {
  if (Object.hasOwn(FIXED_LABELS, key)) {
    const rest = (setting ?? []).filter((item) => item.key !== key);
    if (label) return [...rest, { key, place: 'main', label }];
    return rest.length ? rest : null;
  }
  return completeMenu(keys, setting).map((item) =>
    item.key !== key ? item : { key, place: item.place, ...(label ? { label } : {}) },
  );
}

/** 补全：设置里没提到的菜单接在最后、放左栏 */
export function completeMenu(keys: MenuKeys, setting: MenuSetting): readonly MenuItemSetting[] {
  const saved = setting ?? [];
  const known = new Set(saved.map((item) => item.key));
  const result = [...saved];
  for (const item of keys) {
    const key = typeof item === 'string' ? item : item.to;
    if (!known.has(key))
      result.push({ key, place: typeof item !== 'string' && item.defaultHidden ? 'hidden' : 'main' });
  }
  return result;
}

export function arrangeMenu<T extends MenuSource>(items: readonly T[], setting: MenuSetting): Arranged<T> {
  const byKey = new Map(items.map((item) => [item.to, item]));
  const order = completeMenu([...byKey.values()], setting);
  const at = (place: MenuPlace) =>
    order.flatMap((entry) => {
      const item = entry.place === place ? byKey.get(entry.key) : undefined;
      if (!item) return [];
      return [entry.label ? { ...item, label: entry.label } : item];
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
  const moved = order.find((item) => item.key === key);
  return [...rest.slice(0, at), { ...moved, key, place }, ...rest.slice(at)];
}
