import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { renderWithApp, routeFetch } from '../../test/render';
import type { ConversationSummary } from '../../api/conversations';
import { ConversationItem } from './ConversationItem';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/workspaces/default';
const conv = (patch: Partial<ConversationSummary>): ConversationSummary => ({
  id: 'c1',
  title: '对比两版差旅管理办法',
  source: '',
  preset: '',
  createdAt: null,
  updatedAt: null,
  running: false,
  waiting: null,
  unread: false,
  failed: false,
  ...patch,
});

describe('侧栏会话状态', () => {
  it('在跑转圈、等审批写「待确认」、等回答写「待回答」、没看过一个点、失败一个红点（2026-12-11 设计稿）', () => {
    const { unmount } = renderWithApp(<ConversationItem item={conv({ running: true })} />);
    expect(screen.getByRole('img', { name: '正在运行' })).toBeInTheDocument();
    unmount();
    const waiting = renderWithApp(<ConversationItem item={conv({ running: true, waiting: 'approval' })} />);
    expect(screen.getByText('待确认')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: '正在运行' })).not.toBeInTheDocument();
    waiting.unmount();
    const input = renderWithApp(<ConversationItem item={conv({ running: true, waiting: 'input' })} />);
    expect(screen.getByText('待回答')).toBeInTheDocument();
    input.unmount();
    const unread = renderWithApp(<ConversationItem item={conv({ unread: true })} />);
    expect(screen.getByRole('img', { name: '有新结果' })).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveClass('is-unread');
    unread.unmount();
    renderWithApp(<ConversationItem item={conv({ unread: true, failed: true })} />);
    expect(screen.getByRole('img', { name: '执行出错' })).toBeInTheDocument();
  });

  it('行菜单里标未读、标已读', async () => {
    const calls = routeFetch({
      [`POST ${B}/conversations/c1/unread`]: new Response(null, { status: 204 }),
      [`POST ${B}/conversations/c1/read`]: new Response(null, { status: 204 }),
    });
    const first = renderWithApp(<ConversationItem item={conv({})} />);
    await userEvent.click(screen.getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '标为未读' }));
    await waitFor(() => expect(calls.find('POST', `${B}/conversations/c1/unread`)).toHaveLength(1));
    first.unmount();
    renderWithApp(<ConversationItem item={conv({ unread: true })} />);
    await userEvent.click(screen.getByRole('button', { name: /更多操作/ }));
    const menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByRole('menuitem', { name: '标为已读' }));
    await waitFor(() => expect(calls.find('POST', `${B}/conversations/c1/read`)).toHaveLength(1));
  });
});
