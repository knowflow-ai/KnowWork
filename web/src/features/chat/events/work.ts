/**
 * 正在进行的工作：智能体派出去的子智能体（subagent）、放在后台跑的命令（background_job），服务端从官方会话日志里投影来
 * （events_v1.py）。子智能体的名字和它自己那边的一轮分两路来，先后不定，按编号合到一起；没有名字的（子智能体再派出去的、
 * 旧对话里以前的写法）不列。
 */
import { stepTarget } from './stepLabels';
import type { ChatState, V1Event, WorkView } from './types';

/** 子智能体留最近几步 */
const MAX_STEPS = 3;

const ENDED: Readonly<Record<string, WorkView['status']>> = { stopped: 'stopped', failed: 'failed' };

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function stepOf(value: unknown): WorkView['steps'][number] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { name, arguments: args } = value as { name?: unknown; arguments?: unknown };
  return typeof name === 'string' ? { name, arguments: text(args) ?? '' } : undefined;
}

function changed(item: WorkView, event: V1Event): WorkView {
  const { data, time } = event;
  if (event.type === 'item.started') {
    // 能接着派活的子智能体会再跑一轮：用时从这一轮算
    const label = text(data.label);
    const callId = text(data.call_id);
    return {
      ...item,
      status: 'running',
      startedAt: time,
      endedAt: undefined,
      steps: [],
      ...(label ? { label } : {}),
      ...(callId ? { callId } : {}),
    };
  }
  if (event.type === 'item.updated') {
    const label = text(data.label);
    const step = stepOf(data.step);
    return {
      ...item,
      ...(label ? { label } : {}),
      ...(step ? { steps: [...item.steps, step].slice(-MAX_STEPS) } : {}),
    };
  }
  return { ...item, status: ENDED[text(data.status) ?? ''] ?? 'done', endedAt: time };
}

export function onWork(state: ChatState, event: V1Event, id: string): ChatState {
  const kind = event.kind === 'subagent' ? 'subagent' : 'job';
  const known = state.work.find((item) => item.id === id);
  // 只知道名字、还没开始跑的算没在跑
  const next = changed(known ?? { id, kind, status: 'done', steps: [] }, event);
  return {
    ...state,
    work: known ? state.work.map((item) => (item.id === id ? next : item)) : [...state.work, next],
  };
}

/** 日志里还在跑的（有名字的） */
export function runningWork(work: readonly WorkView[]): readonly WorkView[] {
  return work.filter((item) => item.status === 'running' && item.label !== undefined);
}

/**
 * 输入框上方列哪些：还在跑的，加上和它们同一批、已经结束的（最早那件开始之后才结束的）；一件在跑的都没有就不列。
 * ended 是执行的一方说已经不在了的（宿主重启过，日志里没有结束记录）。
 */
export function shownWork(work: readonly WorkView[], ended: ReadonlySet<string>): readonly WorkView[] {
  const running = runningWork(work).filter((item) => !ended.has(item.id));
  if (running.length === 0) return [];
  const since = Math.min(...running.map((item) => item.startedAt ?? 0));
  const settled = work.filter(
    (item) => item.status !== 'running' && item.label !== undefined && (item.endedAt ?? 0) > since,
  );
  return [...running, ...settled];
}

/** 标题：子智能体的名字；后台任务用发起它的那次工具调用写的说明（官方 bash 必带），没有就用命令第一行 */
export function workTitleOf(state: Pick<ChatState, 'runs'>, item: WorkView): string {
  const step = item.callId
    ? Object.values(state.runs)
        .flatMap((run) => run.steps)
        .find((s) => s.callId === item.callId)
    : undefined;
  return (step ? stepTarget(step) : undefined) ?? (item.label ?? '').split('\n')[0] ?? '';
}
