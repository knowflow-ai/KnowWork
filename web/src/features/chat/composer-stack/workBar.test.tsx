import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '../../../test/user';
import { renderWithApp } from '../../../test/render';
import type { WorkView } from '../events/types';
import type { WorkActions } from '../sources';
import { useLiveWork } from '../useLiveWork';
import { WorkBar } from './WorkBar';

const CHILD: WorkView = {
  id: 'child',
  kind: 'subagent',
  label: '看华东供应商的合同',
  status: 'running',
  startedAt: Date.now() - 72_000,
  steps: [{ name: 'knowledge_search', arguments: '{"query":"框架协议"}' }],
};
const JOB: WorkView = {
  id: 'bash-1',
  kind: 'job',
  label: 'python3 a.py',
  status: 'running',
  startedAt: Date.now() - 5_000,
  steps: [],
};

function actions(more: Partial<WorkActions> = {}): WorkActions {
  return {
    running: vi.fn(async () => ['child', 'bash-1']),
    stop: vi.fn(async () => undefined),
    output: vi.fn(async () => ({ text: '', truncated: false })),
    noOutputYet: '还没有输出',
    ...more,
  };
}

/** 照会话页的接法：先核对还在不在跑，再列 */
function Bar({ work, given }: { readonly work: readonly WorkView[]; readonly given?: WorkActions }) {
  const shown = useLiveWork('server', 'c1', work, given);
  return <WorkBar conversationId="c1" work={shown} titleOf={(item) => item.label ?? ''} actions={given} />;
}

const HEADING = /1 个子智能体、1 个后台任务正在进行/;

describe('正在进行的工作', () => {
  it('收起是一行；点开看每件在做什么；停止要按两下，移开就恢复', async () => {
    const given = actions();
    renderWithApp(<Bar work={[CHILD, JOB]} given={given} />);
    await userEvent.click(await screen.findByRole('button', { name: HEADING }));
    expect(screen.getByText(/框架协议/)).toBeInTheDocument();
    const stop = () => screen.getByRole('button', { name: '停止：看华东供应商的合同' });
    await userEvent.click(stop());
    fireEvent.pointerLeave(screen.getByRole('button', { name: '确认停止：看华东供应商的合同' }));
    await userEvent.click(stop());
    expect(given.stop).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: '确认停止：看华东供应商的合同' }));
    expect(given.stop).toHaveBeenCalledWith('c1', 'child');
  });

  it('点一件后台任务看命令与输出，没有输出时说明', async () => {
    renderWithApp(<Bar work={[CHILD, JOB]} given={actions()} />);
    await userEvent.click(await screen.findByRole('button', { name: HEADING }));
    await userEvent.click(screen.getByRole('button', { name: /python3 a\.py.*秒/ }));
    expect(await screen.findByText('还没有输出')).toBeInTheDocument();
  });

  it('执行的一方说已经不在了的不再显示；停不掉时提示、还能再按', async () => {
    const stop = vi.fn(async () => Promise.reject(new Error('x')));
    renderWithApp(<Bar work={[CHILD, JOB]} given={actions({ running: async () => ['bash-1'], stop })} />);
    await userEvent.click(await screen.findByRole('button', { name: /^1 个后台任务正在进行/ }));
    await userEvent.click(screen.getByRole('button', { name: '停止：python3 a.py' }));
    await userEvent.click(screen.getByRole('button', { name: '确认停止：python3 a.py' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '停止：python3 a.py' })).toBeEnabled());
  });

  it('不能操作的对话只看、不给停止；没有在跑的什么都不画', async () => {
    const { unmount } = renderWithApp(<Bar work={[CHILD, JOB]} />);
    await userEvent.click(screen.getByRole('button', { name: HEADING }));
    expect(screen.queryByRole('button', { name: /^停止/ })).toBeNull();
    unmount();
    renderWithApp(<Bar work={[{ ...CHILD, status: 'done', endedAt: 1 }]} given={actions()} />);
    expect(screen.queryByRole('region', { name: '正在进行的工作' })).toBeNull();
  });
});
