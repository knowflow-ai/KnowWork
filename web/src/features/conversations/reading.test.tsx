import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, waitFor } from '@testing-library/react';
import { renderWithApp, routeFetch } from '../../test/render';
import { useMarkRead } from './reading';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const READ = '/api/workspaces/default/conversations/c1/read';

/** 轮次由测试从外面改（同页面上一轮回答结束） */
const control: { setTurn: (turn: number) => void } = { setTurn: () => undefined };

function Probe() {
  const [turn, setTurn] = useState<number>();
  useEffect(() => {
    control.setTurn = setTurn;
  }, []);
  useMarkRead('c1', turn, true);
  return null;
}

const turnEnds = (turn: number) =>
  act(() => {
    control.setTurn(turn);
  });

describe('打开着的对话标已读', () => {
  it('切到这段对话标一次；看着它结束了新的一轮再标；窗口在后台时不标，回到前台补上', async () => {
    const calls = routeFetch({ [`POST ${READ}`]: new Response(null, { status: 204 }) });
    const bodies = () => calls.find('POST', READ).map((call) => call.body);
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    renderWithApp(<Probe />);
    await waitFor(() => expect(bodies()).toEqual([{}]));
    turnEnds(2);
    await waitFor(() => expect(bodies()).toEqual([{}, { turn: 2 }]));
    turnEnds(2);
    focused.mockReturnValue(false);
    turnEnds(3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bodies()).toHaveLength(2);
    focused.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(bodies()).toEqual([{}, { turn: 2 }, { turn: 3 }]));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bodies()).toHaveLength(3);
  });
});
