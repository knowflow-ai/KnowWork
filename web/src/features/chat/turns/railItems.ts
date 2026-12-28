/** 长对话左边的轮次条要的数据：每一轮一格，悬停时看这一轮问了什么、答了什么（官方 dsh-client-ui-chat 的 TurnRailItem）。 */
import type { TurnRailItem } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/turn-rail-items.ts';
import { withoutImages } from '../components/citations';
import type { ChatState, TimelineEntry } from '../events/types';
import { typedText } from '../quotes';

/** 预览长度，同官方 turn-navigation.ts（问一行、答三行，再长也看不见） */
const PROMPT_LIMIT = 50;
const RESPONSE_LIMIT = 120;

function preview(text: string, limit: number): string {
  const line = text
    .slice(0, limit * 4)
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > limit - 1 ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

export interface TurnEntry {
  readonly entry: TimelineEntry;
  /** 第几轮，从 1 数；用户的话、自动发起的通知算进它引出的那一轮 */
  readonly turn: number;
}

/** 时间线上每一项归哪一轮：一轮到它的回答为止，后面的归下一轮 */
export function numberTurns(timeline: readonly TimelineEntry[]): readonly TurnEntry[] {
  // 流式输出时每来一段都要重算，只走一遍，不为每一项从头数
  let turn = 1;
  return timeline.map((entry) => ({ entry, turn: entry.type === 'run' ? turn++ : turn }));
}

/** 轮次条的每一格；只有 / 命令、压缩说明的不算一轮 */
export function railItems(
  entries: readonly TurnEntry[],
  { runs }: Pick<ChatState, 'runs'>,
): readonly TurnRailItem[] {
  const turns = new Map<number, TimelineEntry[]>();
  for (const { entry, turn } of entries) {
    const own = turns.get(turn);
    if (own) own.push(entry);
    else turns.set(turn, [entry]);
  }
  return [...turns].flatMap(([turn, own]): readonly TurnRailItem[] => {
    const asked = own.find((entry) => entry.type === 'user');
    const trigger = own.find((entry) => entry.type === 'trigger');
    const run = own.find((entry) => entry.type === 'run');
    if (!asked && !run) return [];
    const answer = run ? (runs[run.runId]?.answer ?? '') : '';
    return [
      {
        turn,
        // 不是人发起的（定时任务等）写它的任务内容
        prompt: preview(asked ? typedText(asked.message.text) : (trigger?.trigger.text ?? ''), PROMPT_LIMIT),
        response: preview(withoutImages(answer), RESPONSE_LIMIT),
        // 对话的事件一次全部拉到，每一轮都在页面上
        anchor: { kind: 'loaded', key: String(turn) },
      },
    ];
  });
}
