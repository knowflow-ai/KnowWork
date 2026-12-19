import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { ContextMenuOverlay } from '../../official/contextMenu';
import { useComposerInbox } from '../chat/editRequest';
import type { ConversationFiles } from '../chat/sources';
import { openFilesPageIn } from './pane';
import { PaneContentProvider, WorkspacePane, type PaneContent } from './WorkspacePane';
import { bindWorkspaceFiles, displayPathOf, fileAddressIn, sourcePathOf } from './workspaceFiles';

afterEach(() => window.localStorage.clear());

const content: PaneContent = {
  fileBody: (path) => <section aria-label={path}>正文：{path}</section>,
  pluginBody: () => null,
  viewBody: () => null,
  pluginTitle: () => undefined,
};

/** 工作文件夹 /w：根下一个文件夹 out、一个文件 notes.md；out 里一个 report.docx */
function source(overrides: Partial<ConversationFiles> = {}) {
  const changed: (() => void)[] = [];
  const list = vi.fn<NonNullable<ConversationFiles['list']>>(async (_id, path) => ({
    root: '/w',
    path,
    truncated: false,
    entries:
      path === ''
        ? [
            { name: 'out', type: 'directory' },
            { name: 'notes.md', type: 'file' },
          ]
        : path === 'out'
          ? [{ name: 'report.docx', type: 'file' }]
          : [],
  }));
  const files: ConversationFiles = {
    read: async () => new ArrayBuffer(0),
    list,
    watch: (_id, _path, listener) => {
      changed.push(listener);
      return () => undefined;
    },
    search: vi.fn(async () => ({
      matches: [{ path: 'out/report.docx', type: 'file' as const }],
      truncated: false,
      incomplete: false,
    })),
    mention: vi.fn(async (_id: string, path: string) => `@${path}`),
    folder: { get: () => '/w', subscribe: () => () => undefined },
    ...overrides,
  };
  return { files, list, changed };
}

function mount(conversationId: string, files?: ConversationFiles) {
  const unbind = files === undefined ? () => undefined : bindWorkspaceFiles(conversationId, files);
  render(
    <PaneContentProvider value={content}>
      <WorkspacePane
        conversationId={conversationId}
        hasFiles={files !== undefined}
        onPresentation={() => undefined}
      />
      <ContextMenuOverlay shortcuts={[]} renderIcon={() => null} />
    </PaneContentProvider>,
  );
  act(() => openFilesPageIn(conversationId));
  return unbind;
}

describe('文件页（官方 dsh-client-ui-sidebar-files）', () => {
  it('树根是工作文件夹：逐层按相对路径问来源；点文件开标签，交给正文的是相对路径', async () => {
    const { files, list } = source();
    mount('fp-1', files);
    await userEvent.click(await screen.findByRole('button', { name: 'out' }));
    await userEvent.click(await screen.findByRole('button', { name: 'report.docx' }));
    expect(list).toHaveBeenCalledWith('fp-1', '');
    expect(list).toHaveBeenCalledWith('fp-1', 'out');
    expect(await screen.findByRole('region', { name: 'out/report.docx' })).toBeInTheDocument();
    // 回答里的链接（相对路径）和树打开的是同一个标签地址
    expect(fileAddressIn('fp-1', 'out/report.docx')).toBe(
      'dsh-resource://file/session/fp-1//w/out/report.docx',
    );
    expect(sourcePathOf('fp-1', '/w/out/report.docx')).toBe('out/report.docx');
  });

  it('宿主写法（/sessions/<这段对话>/…）和工作文件夹写法是同一个文件：同一个标签地址，标签上显示工作文件夹里的写法', async () => {
    const { files } = source();
    mount('fp-h', files);
    expect(fileAddressIn('fp-h', '/sessions/fp-h/out/report.docx')).toBe(
      fileAddressIn('fp-h', 'out/report.docx'),
    );
    expect(displayPathOf('fp-h', '/sessions/fp-h/out/report.docx')).toBe('/w/out/report.docx');
    expect(displayPathOf('fp-h', 'out/report.docx')).toBe('/w/out/report.docx');
    // 之前存下的标签地址还是宿主写法：交给来源的照样是相对路径
    expect(sourcePathOf('fp-h', '/sessions/fp-h/out/report.docx')).toBe('out/report.docx');
    expect(displayPathOf('fp-h', '/sessions/other/a.md')).toBe('/sessions/other/a.md'); // 别的对话的不换
    await screen.findByRole('button', { name: 'notes.md' });
    expect(screen.queryByText(/工作目录一段时间没用已经回收/)).toBeNull();
  });

  it('工作目录已回收（列目录回 live=false）：树上方说明列的是交付过的文件', async () => {
    const { files } = source();
    const list = files.list;
    mount('fp-r', {
      ...files,
      list: async (id, path) => ({ ...(await list!(id, path)), live: false }),
    });
    expect(
      await screen.findByText(/工作目录一段时间没用已经回收，这里列的是对话里交付过的文件/),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'notes.md' })).toBeInTheDocument();
  });

  it('来源说变了（云端是一轮回答结束）就重新列这一层', async () => {
    const { files, list, changed } = source();
    mount('fp-2', files);
    expect(await screen.findByRole('button', { name: 'notes.md' })).toBeInTheDocument();
    const before = list.mock.calls.length;
    act(() => changed.forEach((listener) => listener()));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
  });

  it('全工作区搜索：照官方的请求问来源，结果按路径摆成树', async () => {
    const { files } = source();
    mount('fp-3', files);
    await screen.findByRole('button', { name: 'notes.md' });
    await userEvent.click(screen.getByRole('button', { name: '搜索文件' }));
    await userEvent.type(await screen.findByRole('searchbox', { name: '搜索文件' }), 'report');
    await waitFor(() =>
      expect(files.search).toHaveBeenCalledWith(
        'fp-3',
        expect.objectContaining({ query: 'report', includeHidden: false }),
      ),
    );
    // 结果按路径摆成树（命中的字高亮，名字被拆成几段，按行的路径找）
    expect(await screen.findByText('1 个结果')).toBeInTheDocument();
    expect(
      document.querySelector('[data-files-entry="file"][data-files-path="/w/out/report.docx"]'),
    ).not.toBeNull();
  });

  it('文件右键「添加到对话」：写成 @ 引用插进这段对话的输入框', async () => {
    const { files } = source();
    mount('fp-4', files);
    const row = await screen.findByRole('button', { name: 'notes.md' });
    await userEvent.pointer({ keys: '[MouseRight]', target: row });
    const menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByText('添加到对话'));
    await waitFor(() =>
      expect(useComposerInbox.getState().request).toEqual(
        expect.objectContaining({ conversationId: 'fp-4', text: '@notes.md', send: false }),
      ),
    );
    expect(files.mention).toHaveBeenCalledWith('fp-4', 'notes.md');
  });

  it('来源列不出工作文件夹：文件页说还没有工作文件', async () => {
    mount('fp-5');
    expect(await screen.findByText('这段对话还没有工作文件')).toBeInTheDocument();
  });
});
