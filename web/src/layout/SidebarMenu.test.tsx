import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../test/render';
import { register } from '../slots/registry';
import { SidebarMenu } from './SidebarMenu';

afterEach(() => vi.unstubAllGlobals());

const PATH = '/api/workspaces/default/menu';
const api = (items: unknown) => routeFetch({ [`GET ${PATH}`]: jsonResponse({ items }) });
const links = () => screen.getAllByRole('link').map((link) => link.textContent);

describe('左栏菜单按空间设置排', () => {
  it('没设过、取不到设置：和产品自带的一样，没有「更多」', async () => {
    api(null);
    const first = renderWithApp(<SidebarMenu collapsed={false} />);
    await screen.findByRole('link', { name: '技能' });
    expect(links()).toEqual(['技能', '插件']);
    expect(screen.queryByRole('button', { name: '更多' })).toBeNull();
    first.unmount();
    vi.unstubAllGlobals();
    routeFetch({});
    renderWithApp(<SidebarMenu collapsed={false} />);
    await screen.findByRole('link', { name: '技能' });
    expect(links()).toEqual(['技能', '插件']);
  });

  it('收进「更多」的点开才看得到，正开着它的页面时「更多」选中，点了就收起', async () => {
    api([
      { key: '/plugins', place: 'main' },
      { key: '/skills', place: 'more' },
    ]);
    renderWithApp(<SidebarMenu collapsed={false} />, { route: '/chat' });
    const more = await screen.findByRole('button', { name: '更多' });
    expect(links()).toEqual(['插件']);
    expect(more).not.toHaveClass('is-active');
    await userEvent.click(more);
    const group = await screen.findByRole('group', { name: '更多菜单' });
    await userEvent.click(within(group).getByRole('link', { name: '技能' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: '更多菜单' })).toBeNull());
    expect(screen.getByRole('button', { name: '更多' })).toHaveClass('is-active');
  });

  it('侧栏收起时「更多」只有图标，照样点得开', async () => {
    api([{ key: '/skills', place: 'more' }]);
    renderWithApp(<SidebarMenu collapsed />);
    const more = await screen.findByRole('button', { name: '更多' });
    expect(within(more).queryByText('更多')).toBeNull();
    await userEvent.click(more);
    const group = await screen.findByRole('group', { name: '更多菜单' });
    expect(within(group).getByRole('link', { name: '技能' })).toHaveTextContent('技能');
  });

  it('菜单下面固定的几项跟着所在的菜单走：收进「更多」就在「更多」里', async () => {
    register('app.nav', {
      to: '/experts',
      label: '专家',
      icon: null,
      Sub: ({ collapsed }) => (collapsed ? null : <a href="/chat?expert=1">经营分析</a>),
    });
    api([{ key: '/experts', place: 'more' }]);
    // 收起成窄栏时，「更多」里照样是展开的样子
    renderWithApp(<SidebarMenu collapsed />);
    const more = await screen.findByRole('button', { name: '更多' });
    expect(screen.queryByText('经营分析')).toBeNull();
    await userEvent.click(more);
    const group = await screen.findByRole('group', { name: '更多菜单' });
    expect(within(group).getByRole('link', { name: '经营分析' })).toBeInTheDocument();
  });

  it('不显示的哪里都没有', async () => {
    api([
      { key: '/skills', place: 'hidden' },
      { key: '/plugins', place: 'hidden' },
      { key: '/experts', place: 'hidden' },
    ]);
    const { container } = renderWithApp(<SidebarMenu collapsed={false} />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(within(container).queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: '更多' })).toBeNull();
  });
});
