/**
 * 长对话左边的轮次条：一轮一格，悬停看这一轮的问与答，点了跳过去；两轮以上才有，左边空地不够宽时不显示。
 * 直接用官方 TurnNavigator（dsh-client-ui-chat 0.4.0-rc.1），这里只告诉它有哪些轮、正在看哪一轮、消息区多高。
 */
import { useEffect, useMemo, type RefObject } from 'react';
import { zh } from '@deepseek-ai/dsh-client-ui-chat/src/client/locale.ts';
import { TurnNavigator } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnNavigator.tsx';
import type { TurnRailItem } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/turn-rail-items.ts';
import { translator } from '../../../official/locale';
import type { ChatState } from '../events/types';
import { railItems } from './railItems';
import { useActiveTurn } from './useActiveTurn';
import { useTimeline } from './useTimeline';

const t = translator(zh);

interface Props {
  readonly state: ChatState;
  /** 消息区（滚动的那一层，带 data-conversation-scroll） */
  readonly scrollRef: RefObject<HTMLElement | null>;
}

export function TurnRail({ state, scrollRef }: Props) {
  const timeline = useTimeline(state);
  const { runs } = state;
  const items = useMemo(() => railItems(timeline, { runs }), [timeline, runs]);
  const { active, jump } = useActiveTurn(scrollRef, items.length);
  // 官方按消息区的高度摆这一条（居中、最高多高），由放它的页面量好写在消息区上
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return undefined;
    const observer = new ResizeObserver(() =>
      scroller.style.setProperty('--dsh-conversation-viewport-height', `${scroller.clientHeight}px`),
    );
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scrollRef]);
  return (
    <TurnNavigator
      items={items}
      activeTurn={active}
      busyTurn={null}
      onNavigate={(item: TurnRailItem) => jump(item.turn)}
      t={t}
    />
  );
}
