import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { jsonResponse, renderWithApp, routeFetch } from '../../test/render';
import { WaitingElsewhere } from './WaitingElsewhere';

afterEach(() => vi.unstubAllGlobals());

const C = '/api/workspaces/default/conversations';
const item = (id: string, title: string, patch: Record<string, unknown> = {}) => ({
  id,
  title,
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

describe('输入框上面：别的对话在等你', () => {
  it('列出最近一段在等确认或回答的别的对话，点了过去；当前这段在等不提示', async () => {
    routeFetch({
      [`GET ${C}`]: (call) =>
        jsonResponse(
          call.query.get('preset')
            ? { items: [], next: null }
            : {
                items: [
                  item('c1', '对比两版差旅管理办法', { running: true, waiting: 'approval' }),
                  item('c2', '生成部门周报', { running: true, waiting: 'approval' }),
                ],
                next: null,
              },
        ),
    });
    renderWithApp(<WaitingElsewhere currentId="c1" />);
    const link = await screen.findByRole('link', { name: /另一段对话「生成部门周报」在等你确认/ });
    expect(link).toHaveAttribute('href', '/chat/c2');
  });

  it('没有别的对话在等就不显示', async () => {
    const calls = routeFetch({
      [`GET ${C}`]: jsonResponse({
        items: [item('c1', '当前', { running: true, waiting: 'input' })],
        next: null,
      }),
    });
    renderWithApp(<WaitingElsewhere currentId="c1" />);
    await vi.waitFor(() => expect(calls.find('GET', C).length).toBeGreaterThan(0));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
