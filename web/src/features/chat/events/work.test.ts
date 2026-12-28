import { describe, expect, it } from 'vitest';
import { ev } from './fixtures';
import { initialChatState, reduceWire } from './reducer';
import type { WireEvent } from './types';
import { shownWork, workTitleOf } from './work';

const fold = (events: readonly WireEvent[]) => events.reduce(reduceWire, initialChatState);
const none = new Set<string>();

describe('正在进行的工作', () => {
  it('子智能体：名字与进度先后不定都合到一条；只留最近三步；停了写成已停止', () => {
    const step = (name: string) => ({ step: { name, arguments: '{}' } });
    const state = fold([
      ev.runStarted(1),
      ev.work(2, 'subagent', 'child', 'started', {}, 100),
      ev.work(3, 'subagent', 'child', 'updated', { label: '看合同' }),
      ...['a', 'b', 'c', 'd'].map((name, i) => ev.work(4 + i, 'subagent', 'child', 'updated', step(name))),
    ]);
    expect(state.work).toHaveLength(1);
    expect(state.work[0]).toMatchObject({ label: '看合同', status: 'running', startedAt: 100 });
    expect(state.work[0]!.steps.map((s) => s.name)).toEqual(['b', 'c', 'd']);
    expect(state.runs['run-1']!.steps).toEqual([]);
    const ended = fold([
      ev.work(1, 'subagent', 'child', 'updated', { label: '看合同' }),
      ev.work(2, 'subagent', 'child', 'started'),
      ev.work(3, 'subagent', 'child', 'completed', { status: 'stopped' }),
    ]);
    expect(ended.work[0]!.status).toBe('stopped');
  });

  it('没有名字的、只派了还没跑的不列；全部结束就不列', () => {
    const named = ev.work(1, 'subagent', 'a', 'updated', { label: '看合同' });
    expect(shownWork(fold([named, ev.work(2, 'subagent', 'b', 'started')]).work, none)).toEqual([]);
    const done = fold([
      named,
      ev.work(2, 'subagent', 'a', 'started'),
      ev.work(3, 'subagent', 'a', 'completed'),
    ]);
    expect(shownWork(done.work, none)).toEqual([]);
  });

  it('同一批已经做完的跟着列，更早那批的不列；执行的一方说不在了的不算在跑', () => {
    const job = (id: number, item: string, at: number, endAt?: number) => [
      ev.work(id, 'background_job', item, 'started', { label: item }, at),
      ...(endAt === undefined ? [] : [ev.work(id + 1, 'background_job', item, 'completed', {}, endAt)]),
    ];
    const { work } = fold([...job(1, 'old', 10, 20), ...job(3, 'running', 30), ...job(5, 'same', 35, 40)]);
    expect(shownWork(work, none).map((item) => item.id)).toEqual(['running', 'same']);
    expect(shownWork(work, new Set(['running']))).toEqual([]);
  });

  it('后台任务的标题是那次命令写的说明，找不到就用命令第一行', () => {
    const args = JSON.stringify({ command: 'python3 a.py', description: '汇总历史报价' });
    const state = fold([
      ev.runStarted(1),
      ev.toolStarted(2, 'c1', 'bash', args),
      ev.work(3, 'background_job', 'bash-1', 'started', { label: 'python3 a.py\n--x', call_id: 'c1' }),
      ev.work(4, 'background_job', 'bash-2', 'started', { label: 'sleep 9\n--x', call_id: 'gone' }),
    ]);
    expect(state.work.map((item) => workTitleOf(state, item))).toEqual(['汇总历史报价', 'sleep 9']);
  });
});
