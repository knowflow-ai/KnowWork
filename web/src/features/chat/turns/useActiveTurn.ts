/**
 * 正在看第几轮，以及跳到某一轮。规则照官方 dsh-client-ui-chat 的 use-chat-viewport：视口顶部往下一小段的那条线落在
 * 哪一轮就算哪一轮，停在最底下算最后一轮；跳过去停在那一轮上方 24 像素。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { LATEST_GAP } from '../hooks/useFollowLatest';

const LANDING_GAP = 24;
const LINE_MAX = 96;
const LINE_SHARE = 0.2;

const rowsOf = (scroller: HTMLElement) => [...scroller.querySelectorAll<HTMLElement>('[data-chat-turn]')];
const turnOf = (row: HTMLElement | undefined) => (row ? Number(row.dataset.chatTurn) : null);

function readTurn(scroller: HTMLElement): number | null {
  const rows = rowsOf(scroller);
  if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= LATEST_GAP) {
    return turnOf(rows.at(-1));
  }
  const line = scroller.getBoundingClientRect().top + Math.min(LINE_MAX, scroller.clientHeight * LINE_SHARE);
  return turnOf(rows.findLast((row) => row.getBoundingClientRect().top <= line) ?? rows[0]);
}

export function useActiveTurn(scrollRef: RefObject<HTMLElement | null>, turns: number) {
  const [active, setActive] = useState<number | null>(null);
  // 刚跳到的那一轮：靠近末尾的几轮滚不到顶上，按位置算会算成别的轮，没再滚动之前以点的为准
  const landed = useRef<{ readonly turn: number; readonly top: number } | null>(null);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return undefined;
    let frame = 0;
    const read = () => {
      frame = 0;
      const at = landed.current;
      setActive(at?.top === scroller.scrollTop ? at.turn : readTurn(scroller));
    };
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(read);
    };
    schedule();
    scroller.addEventListener('scroll', schedule, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', schedule);
      cancelAnimationFrame(frame);
    };
  }, [scrollRef, turns]);

  const jump = useCallback(
    (turn: number) => {
      const scroller = scrollRef.current;
      const row = scroller && rowsOf(scroller).find((item) => turnOf(item) === turn);
      if (!scroller || !row) return;
      const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      scroller.scrollTo({ top: scroller.scrollTop + top - LANDING_GAP });
      landed.current = { turn, top: scroller.scrollTop };
      setActive(turn);
    },
    [scrollRef],
  );
  return { active, jump };
}
