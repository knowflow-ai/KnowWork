import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../../test/user';
import { renderWithApp } from '../../../test/render';
import type { SentMessage } from '../events/types';
import { QueueBar } from './QueueBar';

function actions() {
  return {
    edit: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    steer: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
  };
}

const sending = (text: string): SentMessage => ({
  localId: `l-${text}`,
  text,
  mode: 'followup',
  afterRuns: 1,
  status: 'sending',
  queued: true,
});

describe('排队栏（官方 QueueDock 接上我们的数据）', () => {
  it('列出排在下一轮的原话；插话发送、删除交给执行的一方', async () => {
    const queue = actions();
    renderWithApp(
      <QueueBar
        conversationId="c1"
        queue={[{ id: 'q1', text: '再加一个图表' }]}
        sending={[]}
        running
        actions={queue}
      />,
    );
    expect(screen.getByText('再加一个图表')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '插话发送' }));
    await waitFor(() => expect(queue.steer).toHaveBeenCalledWith('c1', 'q1'));
    await userEvent.click(screen.getByRole('button', { name: '删除排队消息' }));
    await waitFor(() => expect(queue.remove).toHaveBeenCalledWith('c1', 'q1'));
  });

  it('编辑：改完保存，按原话交给执行的一方', async () => {
    const queue = actions();
    renderWithApp(
      <QueueBar
        conversationId="c2"
        queue={[{ id: 'q2', text: '按月汇总' }]}
        sending={[]}
        running
        actions={queue}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    const editor = screen.getByRole('textbox', { name: '编辑排队消息' });
    await userEvent.clear(editor);
    await userEvent.type(editor, '按季度汇总');
    await userEvent.click(screen.getByRole('button', { name: '保存排队消息' }));
    await waitFor(() => expect(queue.edit).toHaveBeenCalledWith('c2', 'q2', '按季度汇总'));
  });

  it('还没被收进下一轮的显示「发送中…」；几条时收成一行「n 条排队消息」；没有排着的不显示', async () => {
    const queue = actions();
    const { unmount } = renderWithApp(
      <QueueBar
        conversationId="c3"
        queue={[{ id: 'q3', text: '第一条' }]}
        sending={[sending('第二条')]}
        running
        actions={queue}
      />,
    );
    const header = screen.getByRole('button', { name: /2 条排队消息/ });
    expect(within(header).getByText('发送中…')).toBeInTheDocument();
    unmount();
    const { container } = renderWithApp(
      <QueueBar conversationId="c4" queue={[]} sending={[]} running={false} actions={queue} />,
    );
    expect(container.querySelector('[data-queue-dock]')).toBeNull();
  });
});
