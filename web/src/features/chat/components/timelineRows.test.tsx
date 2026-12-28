/** 逐字输出时只重画正在写的那一轮：历史各轮跟着重画的话，几百轮的对话输出时页面一直被占满。 */
import { useState } from 'react';
import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderWithApp } from '../../../test/render';
import { chatReducer, initialChatState } from '../events/reducer';
import { ev } from '../events/fixtures';
import type { ChatState } from '../events/types';
import { MessageList } from './MessageList';

const drawn = vi.hoisted(() => [] as string[]);
vi.mock('./AssistantTurn', () => ({
  AssistantTurn: ({ run, liveText }: { run: { runId: string }; liveText?: string }) => {
    drawn.push(run.runId);
    return <p>{liveText}</p>;
  },
}));
afterEach(cleanup);

it('逐字输出时历史轮次不重画，正在写的那一轮照常往下长', () => {
  const events = [
    ev.runStarted(1, 1),
    ev.message(2, '第一轮的回答', 1),
    ev.runCompleted(3, 1),
    ev.runStarted(4, 2),
  ];
  const settled = events.reduce<ChatState>(
    (s, event) => chatReducer(s, { type: 'wire', event }),
    initialChatState,
  );
  const live = (s: ChatState, offset: number, text: string) =>
    chatReducer(s, { type: 'live', live: { runId: 'run-2', step: 1, offset, text } });
  const first = live(settled, 0, '正在');
  let show: (state: ChatState) => void = () => undefined;
  const Page = () => {
    const [state, setState] = useState(first);
    show = setState;
    return <MessageList state={state} />;
  };
  const { container } = renderWithApp(<Page />);
  expect([...new Set(drawn)]).toEqual(['run-1', 'run-2']);
  drawn.length = 0;
  act(() => show(live(first, 2, '写字')));
  expect([...new Set(drawn)]).toEqual(['run-2']);
  expect(container.textContent).toContain('正在写字');
});
