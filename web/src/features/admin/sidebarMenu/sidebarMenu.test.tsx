import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import SidebarMenuPage from './SidebarMenuPage';

afterEach(() => vi.unstubAllGlobals());

const PATH = '/api/workspaces/default/menu';
const api = (items: unknown) =>
  routeFetch({
    [`GET ${PATH}`]: jsonResponse({ items }),
    [`PUT ${PATH}`]: (call) => jsonResponse(call.body),
    [`DELETE ${PATH}`]: new Response(null, { status: 204 }),
  });
const names = (section: string) =>
  within(screen.getByRole('region', { name: section }))
    .queryAllByRole('listitem')
    .map((row) => row.querySelector('.kw-menu-setting-name')?.firstChild?.textContent);
const choose = async (row: string, action: string) => {
  await userEvent.click(screen.getByRole('button', { name: `${row}：移动` }));
  await userEvent.click(await screen.findByRole('menuitem', { name: action }));
};

describe('侧栏菜单设置页', () => {
  it('没设过：全部在左栏，没改动时不能保存', async () => {
    api(null);
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    expect(names('左栏')).toEqual(['技能', '插件', '定时任务']);
    expect(screen.getAllByText('拖到这里')).toHaveLength(2);
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '恢复默认' })).toBeDisabled();
  });

  it('用行尾菜单移动，预览跟着变，保存时整份提交，停用的模块留着', async () => {
    const calls = api([
      { key: '/metrics', place: 'main' },
      { key: '/skills', place: 'main' },
    ]);
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    await choose('插件', '上移');
    await choose('定时任务', '移到「更多」');
    await choose('技能', '不显示');
    expect([names('左栏'), names('更多'), names('不显示')]).toEqual([['插件'], ['定时任务'], ['技能']]);
    const preview = screen.getByRole('complementary', { name: '预览' });
    expect(preview).toHaveTextContent('预览新对话插件更多');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    expect(calls.find('PUT', PATH)[0]?.body).toEqual({
      items: [
        { key: '/metrics', place: 'main' },
        { key: '/plugins', place: 'main' },
        { key: '/schedules', place: 'more' },
        { key: '/skills', place: 'hidden' },
      ],
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeDisabled());
  });

  it('拖动：拖到某一行前面，拖到空的一段', async () => {
    api(null);
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    const row = (name: string) => screen.getByRole('button', { name: `${name}：移动` }).closest('li')!;
    const drag = (name: string, target: Element) => {
      const start = createEvent.dragStart(row(name));
      Object.defineProperty(start, 'dataTransfer', { value: { setData: vi.fn() } });
      fireEvent(row(name), start);
      fireEvent.dragOver(target);
      fireEvent.drop(target);
    };
    drag('插件', row('技能'));
    expect(names('左栏')).toEqual(['插件', '技能', '定时任务']);
    drag('技能', screen.getAllByText('拖到这里')[1]!);
    expect(names('不显示')).toEqual(['技能']);
  });

  it('恢复默认：也要点保存才生效', async () => {
    const calls = api([{ key: '/skills', place: 'hidden' }]);
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    await userEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    expect(names('左栏')).toEqual(['技能', '插件', '定时任务']);
    expect(calls.find('DELETE', PATH)).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('DELETE', PATH)).toHaveLength(1));
    expect(await screen.findByText(/^已保存/)).toBeInTheDocument();
  });
});
