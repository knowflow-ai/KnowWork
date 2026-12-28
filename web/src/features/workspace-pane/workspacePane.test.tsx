import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { ContextMenuOverlay } from '../../official/contextMenu';
import { migrateOldTabs } from './migrate';
import {
  fileAddress,
  openFileIn,
  openPluginTabIn,
  openViewIn,
  pathOfAddress,
  tabs,
  viewAddress,
  viewOfAddress,
} from './pane';
import { usePluginPages } from '../plugin-pages/store';
import { PaneContentProvider, WorkspacePane, type PaneContent } from './WorkspacePane';

afterEach(() => window.localStorage.clear());

const content: PaneContent = {
  fileBody: (path) => <section aria-label={path}>正文：{path}</section>,
  viewBody: (pane, id) => <section aria-label={`${pane}/${id}`}>扩展视图</section>,
};

function mount(conversationId: string) {
  const presented: number[] = [];
  render(
    <PaneContentProvider value={content}>
      <WorkspacePane
        conversationId={conversationId}
        hasFiles
        onPresentation={(p) => presented.push(p.track)}
      />
      {/* 菜单浮层页面里由左栏挂着，这里单独挂一份 */}
      <ContextMenuOverlay shortcuts={[]} renderIcon={() => null} />
    </PaneContentProvider>,
  );
  return presented;
}

describe('右侧工作区（官方停靠面板）', () => {
  it('标签地址：文件、扩展视图各自编码，解得回来，含中文与斜杠', () => {
    expect(pathOfAddress(fileAddress('wp-0', '/w/报告 1.docx'))).toBe('/w/报告 1.docx');
    expect(viewOfAddress(viewAddress('run', 'r/1', '运行 1'))).toEqual({
      pane: 'run',
      id: 'r/1',
      title: '运行 1',
    });
    expect(pathOfAddress(viewAddress('run', 'r1', 'x'))).toBeUndefined();
  });

  it('打开文件：开成标签、展开推挤，对话页让出宽度；同一个再开只聚焦', async () => {
    const presented = mount('wp-1');
    act(() => openFileIn('wp-1', '/w/report.md'));
    expect(await screen.findByRole('region', { name: '/w/report.md' })).toHaveTextContent(
      '正文：/w/report.md',
    );
    await waitFor(() => expect(presented.at(-1)).toBeGreaterThan(0));
    act(() => openFileIn('wp-1', '/w/report.md'));
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['report.md']);
  });

  it('存下来的宽度比现在的窗口放得下的宽：按窗口收，给对话栏留 320', async () => {
    window.localStorage.setItem('kw.workspace-pane.width', '5000');
    const presented = mount('wp-w');
    act(() => openFileIn('wp-w', '/w/wide.md'));
    await waitFor(() => expect(presented.at(-1)).toBe(window.innerWidth - 320));
  });

  it('扩展的视图也开成标签；收起后对话页不再让出宽度', async () => {
    const presented = mount('wp-2');
    act(() => openViewIn('wp-2', 'run', 'r1', '审查台'));
    expect(await screen.findByRole('tab', { name: /审查台/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '收起右侧边栏' }));
    await waitFor(() => expect(presented.at(-1)).toBe(0));
  });

  it('插件停用以后它开着的标签还在：写明打不开的原因，不留一片空白', async () => {
    const remove = tabs.register({ id: 'kw-made-1', kind: 'kw-made-1', title: () => '备忘' });
    usePluginPages.setState({ loading: false, panes: [] });
    mount('wp-gone');
    act(() => {
      openPluginTabIn('wp-gone', 'kw-made-1');
      remove();
    });
    expect(await screen.findByText('它所在的插件停用了，或没有对你开放')).toBeInTheDocument();
    act(() => openFileIn('wp-gone', '/w/a.md'));
    expect(await screen.findByRole('region', { name: '/w/a.md' })).toBeInTheDocument();
  });

  it('旧版右栏存在浏览器里的标签搬过来、旧键删掉；坏数据整份不要', async () => {
    window.localStorage.setItem(
      'kw.file-tabs.v1.wp-3',
      JSON.stringify({
        items: [{ path: '/w/a.md' }, { pane: 'run', id: 'r1', title: '审查台' }],
        activeId: '/w/a.md',
        expanded: true,
      }),
    );
    mount('wp-3');
    expect(await screen.findByRole('tab', { name: /审查台/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /a\.md/ })).toBeInTheDocument();
    expect(window.localStorage.getItem('kw.file-tabs.v1.wp-3')).toBeNull();
    window.localStorage.setItem('kw.file-tabs.v1.wp-4', '不是 JSON');
    expect(() => migrateOldTabs('wp-4')).not.toThrow();
    expect(window.localStorage.getItem('kw.file-tabs.v1.wp-4')).toBeNull();
  });

  it('标签右键：关闭、关闭其他标签页（官方标签菜单）', async () => {
    mount('wp-5');
    act(() => openFileIn('wp-5', '/w/a.md'));
    act(() => openFileIn('wp-5', '/w/b.md'));
    const tab = await screen.findByRole('tab', { name: /b\.md/ });
    await userEvent.pointer({ keys: '[MouseRight]', target: tab });
    const menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByText('关闭其他标签页'));
    await waitFor(() => expect(screen.getAllByRole('tab').map((item) => item.textContent)).toEqual(['b.md']));
  });
});
