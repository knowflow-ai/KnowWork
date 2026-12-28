/**
 * 这段对话的时间线（每一项归哪一轮）。逐字输出每秒来几十段，只改 state.live：那时给回同一份，历史各轮据此不用重画
 * （MessageList），轮次条、按 ↑ 找回发过的话也不用重算。
 */
import { useMemo } from 'react';
import { selectTimeline } from '../events/selectors';
import type { ChatState } from '../events/types';
import { numberTurns, type TurnEntry } from './railItems';

export function useTimeline(state: ChatState): readonly TurnEntry[] {
  const { runOrder, runs, sent, discarded, queue, commands, localCommands, compactions } = state;
  return useMemo(
    () =>
      numberTurns(
        selectTimeline({ runOrder, runs, sent, discarded, queue, commands, localCommands, compactions }),
      ),
    [runOrder, runs, sent, discarded, queue, commands, localCommands, compactions],
  );
}
