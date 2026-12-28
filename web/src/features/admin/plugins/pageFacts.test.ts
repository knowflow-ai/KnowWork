import { describe, expect, it } from 'vitest';
import { hasPage, pageFacts } from './labels';

const page = (more = {}) => ({ places: [], ignored: [], methods: [], hosts: [], ...more });

describe('上架前看插件的页面', () => {
  it('写清占的位置、页面能调的操作、外部地址；没有的不列', () => {
    expect(
      pageFacts({
        page: page({ places: ['page', 'pane'], methods: ['approve', 'list'], hosts: ['oa.corp.com'] }),
      }).map((item) => [item.label, item.value]),
    ).toEqual([
      ['页面', '左栏菜单和整页、对话右侧'],
      ['页面能调的操作', 'approve、list'],
      ['页面代码里的外部地址', 'oa.corp.com'],
    ]);
    expect(pageFacts({})).toEqual([]);
  });

  it('页面只放在官方客户端别处的：这里显示不出来，不用提醒', () => {
    const plugin = { page: page({ ignored: ['conversation.composer.dock'] }) };
    expect(hasPage(plugin)).toBe(false);
    expect(pageFacts(plugin).map((item) => item.label)).toEqual(['页面', '这里不显示的位置']);
  });
});
