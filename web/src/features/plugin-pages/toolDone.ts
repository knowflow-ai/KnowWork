/**
 * 智能体在对话里用完一个工具，告诉开着的插件页面（ctx.knowwork.onToolDone）：例如用户说「帮我记一条」，右侧的列表
 * 跟着刷新。只报工具名，关心哪几个由页面自己说。
 */
import { useEffect, useRef } from 'react';
import type { ChatState } from '../chat/events/types';

type Listener = (names: ReadonlySet<string>) => void;
const listeners = new Set<Listener>();

/** 这几个工具里有做完的就叫 done；返回取消的函数 */
export function onToolDone(tools: readonly string[], done: () => void): () => void {
  const listener: Listener = (names) => {
    if (tools.some((name) => names.has(name))) done();
  };
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** 各工具做完了几次（成功、失败都算） */
function countDone(state: ChatState): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const runId of state.runOrder)
    for (const { name, status } of state.runs[runId]?.steps ?? [])
      if (status === 'done' || status === 'error') counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

/** 对话视图挂着它：比上一次多做完了哪些工具 */
export function useToolDoneNotice(state: ChatState): void {
  const seen = useRef<ReadonlyMap<string, number> | undefined>(undefined);
  useEffect(() => {
    const before = seen.current;
    const now = countDone(state);
    seen.current = now;
    if (before === undefined) return;
    const fresh = new Set(
      [...now].filter(([name, count]) => count > (before.get(name) ?? 0)).map(([name]) => name),
    );
    if (fresh.size > 0) for (const listener of [...listeners]) listener(fresh);
  }, [state]);
}
