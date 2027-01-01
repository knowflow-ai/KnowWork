import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import { useWorkspaceStore } from '../../../stores/workspace';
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
  await userEvent.click(screen.getByRole('button', { name: `${row}：操作` }));
  await userEvent.click(await screen.findByRole('menuitem', { name: action }));
};

describe('侧栏菜单设置页', () => {
  it('没设过：全部在左栏，固定入口不可移动', async () => {
    api(null);
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    expect(names('左栏')).toEqual(['新对话', '技能', '插件', '定时任务', '更多']);
    expect(screen.getAllByText('拖到这里')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.getByRole('button', { name: '新对话：操作' }).closest('li')).toHaveAttribute(
      'draggable',
      'false',
    );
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
    expect([names('左栏'), names('更多'), names('不显示')]).toEqual([
      ['新对话', '插件', '更多'],
      ['定时任务'],
      ['技能'],
    ]);
    const preview = screen.getByRole('complementary', { name: '侧栏预览' });
    expect(preview).toHaveTextContent('插件更多');
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    expect(calls.find('PUT', PATH)[0]?.body).toEqual({
      items: [
        { key: '/metrics', place: 'main' },
        { key: '/plugins', place: 'main' },
        { key: '/schedules', place: 'more' },
        { key: '/skills', place: 'hidden' },
      ],
    });
    expect(await screen.findByText('已自动保存')).toBeInTheDocument();
  });

  it('拖动：拖到某一行前面，拖到空的一段', async () => {
    api(null);
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    const row = (name: string) => screen.getByRole('button', { name: `${name}：操作` }).closest('li')!;
    const drag = (name: string, target: Element) => {
      const start = createEvent.dragStart(row(name));
      Object.defineProperty(start, 'dataTransfer', { value: { setData: vi.fn() } });
      fireEvent(row(name), start);
      fireEvent.dragOver(target);
      fireEvent.drop(target);
    };
    drag('插件', row('技能'));
    expect(names('左栏')).toEqual(['新对话', '插件', '技能', '定时任务', '更多']);
    drag('技能', screen.getAllByText('拖到这里')[1]!);
    expect(names('不显示')).toEqual(['技能']);
  });

  it('确认后恢复默认，取消则保留名称和位置', async () => {
    const calls = api([
      { key: '@new-chat', label: '开始会话', place: 'main' },
      { key: '/skills', place: 'hidden' },
    ]);
    renderWithApp(<SidebarMenuPage />);
    const reset = await screen.findByRole('button', { name: '恢复默认' });
    await userEvent.click(reset);
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(calls.find('DELETE', PATH)).toHaveLength(0);
    expect(names('左栏')[0]).toBe('开始会话');
    await userEvent.click(reset);
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '恢复默认' }),
    );
    await waitFor(() => expect(calls.find('DELETE', PATH)).toHaveLength(1));
    expect(names('左栏')).toEqual(['新对话', '技能', '插件', '定时任务', '更多']);
    expect(await screen.findByText('已自动保存')).toBeInTheDocument();
  });

  it('固定入口只可改名，更多的分组、移动操作、预览都跟着变', async () => {
    const calls = api(null);
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    await choose('更多', '重命名');
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '其他应用' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(input).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('region', { name: '其他应用' })).toBeInTheDocument();
    await choose('插件', '移到「其他应用」');
    await userEvent.click(screen.getByRole('button', { name: '新对话' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' 开始会话 ' } });
    fireEvent.blur(screen.getByRole('textbox'));
    const preview = within(screen.getByRole('complementary'));
    expect(preview.getByText('开始会话')).toBeInTheDocument();
    await userEvent.click(preview.getByRole('button', { name: '其他应用' }));
    expect(await screen.findByRole('group', { name: '其他应用菜单预览' })).toHaveTextContent('插件');
    await screen.findByText('已自动保存');
    expect(calls.find('PUT', PATH).at(-1)?.body).toEqual({
      items: expect.arrayContaining([
        { key: '@new-chat', place: 'main', label: '开始会话' },
        { key: '@more', place: 'main', label: '其他应用' },
        { key: '/plugins', place: 'more' },
      ]),
    });
  });

  it('改名可以取消，跨分组仍保留新名字，恢复原名不改变位置', async () => {
    const calls = api(null);
    renderWithApp(<SidebarMenuPage />);
    await userEvent.click(await screen.findByRole('button', { name: '技能' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '取消这个名字' } });
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(calls.find('PUT', PATH)).toHaveLength(0);
    await choose('技能', '重命名');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '工具箱' } });
    await userEvent.click(screen.getByRole('button', { name: '确认修改' }));
    await choose('工具箱', '不显示');
    expect(names('不显示')).toEqual(['工具箱']);
    await screen.findByText('已自动保存');
    expect(calls.find('PUT', PATH).at(-1)?.body).toMatchObject({
      items: expect.arrayContaining([{ key: '/skills', place: 'hidden', label: '工具箱' }]),
    });
    await choose('工具箱', '恢复原名');
    expect(names('不显示')).toEqual(['技能']);
    await screen.findByText('已自动保存');
    expect(calls.find('PUT', PATH).at(-1)?.body).toMatchObject({
      items: expect.arrayContaining([{ key: '/skills', place: 'hidden' }]),
    });
  });

  it('请求失败保留调整，重试提交同一份', async () => {
    let fail = true;
    const calls = routeFetch({
      [`GET ${PATH}`]: jsonResponse({ items: null }),
      [`PUT ${PATH}`]: (call) => (fail ? jsonResponse({}, 503) : jsonResponse(call.body)),
    });
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    await choose('技能', '不显示');
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(names('不显示')).toEqual(['技能']);
    fail = false;
    await userEvent.click(retry);
    await screen.findByText('已自动保存');
    expect(calls.find('PUT', PATH)[1]?.body).toEqual(calls.find('PUT', PATH)[0]?.body);
    expect(names('不显示')).toEqual(['技能']);
  });

  it('上一次尚未写完时继续编辑，按顺序保存，旧响应不会覆盖后续编辑', async () => {
    let release!: () => void;
    const first = new Promise<void>((resolve) => {
      release = resolve;
    });
    let busy = false;
    let overlap = false;
    const calls = routeFetch({
      [`GET ${PATH}`]: jsonResponse({ items: null }),
      [`PUT ${PATH}`]: async (call) => {
        if (busy) overlap = true;
        busy = true;
        await first;
        busy = false;
        return jsonResponse(call.body);
      },
    });
    renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    await choose('技能', '不显示');
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    await choose('插件', '移到「更多」');
    // 等第二份改动进入队列，再放行第一份。
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(calls.find('PUT', PATH)).toHaveLength(1);
    release();
    await screen.findByText('已自动保存');
    expect(overlap).toBe(false);
    expect(calls.find('PUT', PATH)).toHaveLength(2);
    expect(names('不显示')).toEqual(['技能']);
    expect(names('更多')).toEqual(['插件']);
    expect(calls.find('PUT', PATH)[1]?.body).toEqual({
      items: expect.arrayContaining([
        { key: '/skills', place: 'hidden' },
        { key: '/plugins', place: 'more' },
      ]),
    });
  });

  it('切换空间时立即提交未发出的改动，写入原空间', async () => {
    const calls = api(null);
    const view = renderWithApp(<SidebarMenuPage />);
    await screen.findByRole('region', { name: '左栏' });
    await choose('技能', '不显示');
    try {
      useWorkspaceStore.setState({ id: 'other' });
      view.unmount();
      await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
      expect(calls.find('PUT', '/api/workspaces/other/menu')).toHaveLength(0);
    } finally {
      useWorkspaceStore.setState({ id: 'default' });
    }
  });
});
