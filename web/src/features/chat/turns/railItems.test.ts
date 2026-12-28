import { describe, expect, it } from 'vitest';
import type { ChatState, RunView, TimelineEntry } from '../events/types';
import { numberTurns, railItems } from './railItems';

const user = (id: string, text: string): TimelineEntry => ({
  type: 'user',
  message: { localId: id, text, mode: 'followup', afterRuns: 0, status: 'sent' },
});
const run = (runId: string): TimelineEntry => ({ type: 'run', runId });
const fired = (text: string): TimelineEntry => ({
  type: 'trigger',
  trigger: { id: 't', source: 'schedule', text, time: 0 },
});
const state = (answers: Record<string, string>) =>
  ({
    runs: Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, { answer } as RunView])),
  }) as unknown as ChatState;

describe('轮次条的数据', () => {
  it('问和它引出的回答是同一轮，刚发出、还没开始答的自成一轮', () => {
    const entries = numberTurns([
      user('a', '一'),
      run('r1'),
      user('b', '二'),
      user('c', '插话'),
      run('r2'),
      user('d', '三'),
    ]);
    expect(entries.map((item) => item.turn)).toEqual([1, 1, 2, 2, 2, 3]);
    const items = railItems(entries, state({ r1: '答一', r2: '答二' }));
    expect(items.map(({ turn, prompt, response }) => [turn, prompt, response])).toEqual([
      [1, '一', '答一'],
      [2, '二', '答二'],
      [3, '三', ''],
    ]);
  });

  it('没有人问的轮次（定时任务）也有一格；预览截短、去掉引用', () => {
    const items = railItems(
      numberTurns([
        fired('每周一汇总报销'),
        run('r1'),
        user('a', `> 引用的话\n\n${'长'.repeat(80)}`),
        run('r2'),
      ]),
      state({ r1: '到点了', r2: '好[IMG:1:0]' }),
    );
    expect(items[0]).toMatchObject({ prompt: '每周一汇总报销', response: '到点了' });
    expect(items[1]?.prompt).toBe(`${'长'.repeat(49)}…`);
    expect(items[1]?.response).toBe('好');
  });
});
