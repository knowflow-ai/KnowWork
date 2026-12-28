import { describe, expect, it } from 'vitest';
import { arrangeMenu, completeMenu, moveMenu } from './menu';

const items = ['/skills', '/plugins', '/library'].map((to) => ({ to }));
const keys = (list: readonly { readonly to: string }[]) => list.map((item) => item.to);

describe('左栏菜单怎么排', () => {
  it('没设过：全部在左栏，按产品自带的顺序', () => {
    expect(arrangeMenu(items, null)).toEqual({ main: items, more: [], hidden: [] });
  });

  it('按设置分段、排序；没提到的排左栏最后；这会儿没有的跳过', () => {
    const arranged = arrangeMenu(items, [
      { key: '/library', place: 'main' },
      { key: '/metrics', place: 'main' },
      { key: '/skills', place: 'more' },
    ]);
    expect(keys(arranged.main)).toEqual(['/library', '/plugins']);
    expect(keys(arranged.more)).toEqual(['/skills']);
    expect(arranged.hidden).toEqual([]);
  });

  it('停用的模块留着位置，再启用回到原位', () => {
    const saved = [
      { key: '/metrics', place: 'main' },
      { key: '/skills', place: 'main' },
    ] as const;
    const moved = moveMenu(completeMenu(keys(items), saved), '/plugins', 'main', '/skills');
    expect(keys(arrangeMenu([...items, { to: '/metrics' }], moved).main)).toEqual([
      '/metrics',
      '/plugins',
      '/skills',
      '/library',
    ]);
  });

  it('移动：排到某个前面、放到一段最后、拖到自己身上不变', () => {
    const order = completeMenu(keys(items), null);
    expect(keys(arrangeMenu(items, moveMenu(order, '/library', 'main', '/skills')).main)).toEqual([
      '/library',
      '/skills',
      '/plugins',
    ]);
    expect(keys(arrangeMenu(items, moveMenu(order, '/skills', 'main')).main)).toEqual([
      '/plugins',
      '/library',
      '/skills',
    ]);
    expect(moveMenu(order, '/skills', 'hidden', '/skills')).toBe(order);
    expect(keys(arrangeMenu(items, moveMenu(order, '/skills', 'hidden')).hidden)).toEqual(['/skills']);
  });
});
