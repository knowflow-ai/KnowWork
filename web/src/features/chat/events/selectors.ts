/** 从界面状态推导显示用的值，均为纯函数。 */
import { turnOfRun } from '../../../api/debug';
import type { Mention } from '../../../api/mentions';
import { INTERNAL_TOOLS } from './runs';
import { stepLabel, toolLabel } from './stepLabels';
import type {
  ApprovalView,
  AskedMessage,
  ChatState,
  QuestionView,
  ResultCard,
  RunState,
  RunView,
  SearchSummary,
  SentMessage,
  TimelineEntry,
  TodoView,
} from './types';
import { visibleCommands } from './commands';

const ENDED = new Set(['completed', 'failed', 'cancelled']);

/** 最近结束的一轮（答完、失败、取消）是第几轮，侧栏的已读用（conversations/reading.ts）；还没有结束的为 undefined */
export function selectEndedTurn(state: ChatState): number | undefined {
  const runId = [...state.runOrder].reverse().find((id) => ENDED.has(state.runs[id]?.status ?? ''));
  return runId === undefined ? undefined : turnOfRun(runId);
}

export function selectRunState(state: ChatState): RunState {
  if (state.approvals.some((a) => a.status === 'pending')) return 'waiting-approval';
  if (state.openRun !== undefined) return 'running';
  return 'idle';
}

export function selectPendingApprovals(state: ChatState): readonly ApprovalView[] {
  return state.approvals.filter((a) => a.status === 'pending');
}

export function selectRunApprovals(state: ChatState, runId: string): readonly ApprovalView[] {
  return state.approvals.filter((a) => a.runId === runId);
}

/** 这一轮提的问题（迟到回答落在后面的轮次，卡片仍留在提问的这一轮）。 */
export function selectRunQuestions(state: ChatState, runId: string): readonly QuestionView[] {
  return state.questions.filter((q) => q.runId === runId);
}

/** 时间线读的那几样，不含正在逐字输出的（live）：useTimeline 据此判断要不要重算 */
export type TimelineSource = Pick<
  ChatState,
  'runOrder' | 'runs' | 'sent' | 'discarded' | 'queue' | 'commands' | 'localCommands' | 'compactions'
>;

/** 本页刚发出、事件流里还没回显的消息：回显到了就合并掉，不显示两遍。
 * 发送接口返回了消息 id 的按 id 认：回显的原话去掉了首尾空白、超长的只留前面一段，按原话认会认不出来。
 * 还没拿到 id 的（请求还在路上，回显可能先到）按去掉首尾空白的原话记数认，不算已被别的消息按 id 认走的。 */
function unechoedSent(
  state: Pick<TimelineSource, 'runOrder' | 'runs' | 'sent' | 'discarded'>,
): readonly SentMessage[] {
  const asked = state.runOrder.flatMap((runId) => state.runs[runId]?.asked ?? []);
  const echoed = new Set(asked.map((m) => m.id));
  const claimed = new Set(state.sent.flatMap((m) => (m.messageId ? [m.messageId] : [])));
  const pending = new Map<string, number>();
  for (const m of asked) {
    if (!claimed.has(m.id)) pending.set(m.text, (pending.get(m.text) ?? 0) + 1);
  }
  const discarded = new Set(state.discarded);
  return state.sent.filter((m) => {
    if (m.messageId) return !echoed.has(m.messageId) && !discarded.has(m.messageId);
    const text = m.text.trim();
    const left = pending.get(text) ?? 0;
    if (left === 0) return true;
    pending.set(text, left - 1);
    return false;
  });
}

/** 本页发出、排着队随停止一起取消了的消息（按发送接口给的消息 id 认）：对话页把原文放回输入框。 */
export function selectDiscardedSent(state: ChatState): readonly SentMessage[] {
  const discarded = new Set(state.discarded);
  return state.sent.filter((m) => m.messageId !== undefined && discarded.has(m.messageId));
}

/**
 * 这段对话里出现过的文件：消息上的附件（名字）和交付的文件（路径），去重、按出现先后。给「提前起编辑器」看
 * （ConversationFiles.prewarm），能不能编辑由给编辑能力的一方按名字判断。
 */
export function selectFileNames(state: ChatState): readonly string[] {
  const asked = state.runOrder.flatMap((runId) => {
    const run = state.runs[runId];
    return [
      ...(run?.asked ?? []).flatMap((m) => (m.attachments ?? []).map((a) => a.name)),
      ...(run?.deliverables ?? []).map((d) => d.path),
    ];
  });
  const sent = state.sent.flatMap((m) => (m.attachments ?? []).map((a) => a.name));
  return [...new Set([...asked, ...sent])];
}

const queuedIds = (state: Pick<ChatState, 'queue'>) => new Set(state.queue.map((item) => item.id));
const isQueued = (message: SentMessage, queue: ReadonlySet<string>) =>
  message.messageId !== undefined && queue.has(message.messageId);

/**
 * 刚发出、这一轮还没开始：消息列表末尾先显示「思考中」，不等发送接口返回、宿主开始这一轮（冷的时候要两三秒）。
 * 有一轮正在跑（插话、排队的消息）时不显示，那一轮自己有进度；发送失败的已经从列表里拿掉了。
 * 停止以后留在排队栏里的、还没被收下的插话也不算：没有人在答，等用户接着发。
 */
export function selectAwaitingReply(state: ChatState): boolean {
  if (state.openRun !== undefined) return false;
  const queue = queuedIds(state);
  return unechoedSent(state).some((m) => m.mode !== 'steer' && !isQueued(m, queue));
}

function askedEntry(index: number, asked: AskedMessage): TimelineEntry {
  const { id, text, attachments, mentions } = asked;
  return {
    type: 'user',
    message: { localId: id, text, mode: 'followup', afterRuns: index, status: 'sent', attachments, mentions },
  };
}

/** 用户消息与轮次按发生顺序交错：每条消息排在发送时已有的那些轮次之后。 */
export function selectTimeline(state: TimelineSource): readonly TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const placed = new Set<string>();
  // 排着的（回答过程中「完成后发送」的）在排队栏里，进对话（回显）之前不挂成气泡
  // （空闲时发的、第一步还没开始就停下的，也会回到排队栏）
  const queue = queuedIds(state);
  const local = unechoedSent(state).filter((m) => m.queued !== true && !isQueued(m, queue));
  const usersBefore = (count: number) =>
    local
      .filter((m) => m.afterRuns <= count && !placed.has(m.localId))
      .map((message) => {
        placed.add(message.localId);
        return { type: 'user' as const, message };
      });
  // 用户执行的 / 命令与上下文压缩：排在当时已有的那些轮次之后（同一处的几条按先后）
  const commands = visibleCommands(state);
  const notes: readonly { readonly entry: TimelineEntry; readonly at: number; readonly after: number }[] = [
    ...commands.map((command) => ({
      entry: { type: 'command' as const, command },
      at: command.time,
      after: command.afterRuns,
    })),
    ...state.compactions.map((compaction) => ({
      entry: { type: 'compaction' as const, compaction },
      at: compaction.time,
      after: compaction.afterRuns,
    })),
  ];
  const notesWhere = (keep: (after: number) => boolean): TimelineEntry[] =>
    notes
      .filter((note) => keep(note.after))
      .sort((a, b) => a.at - b.at)
      .map((note) => note.entry);
  const commandsAfter = (count: number) => notesWhere((after) => after === count);
  state.runOrder.forEach((runId, index) => {
    const run = state.runs[runId];
    const asked = (run?.asked ?? []).map((m) => askedEntry(index, m));
    const trigger = run?.trigger ? [{ type: 'trigger' as const, trigger: run.trigger }] : [];
    entries.push(...commandsAfter(index), ...usersBefore(index), ...trigger, ...asked, {
      type: 'run',
      runId,
    });
  });
  entries.push(
    ...notesWhere((after) => after >= state.runOrder.length),
    ...usersBefore(Number.POSITIVE_INFINITY),
  );
  return entries;
}

/** 最近一条已发出的用户消息，「重新生成」用：本页还没回显的优先，其次是事件流里最近的提问。
 * 连同那一问 @ 的东西一起给，重新回答时照原样再带上，不然就悄悄放宽成全部知识库了。 */
export function selectLastUserMessage(
  state: ChatState,
): { readonly text: string; readonly mentions: readonly Mention[] } | undefined {
  const local = [...unechoedSent(state)].reverse().find((m) => m.status === 'sent');
  if (local) return { text: local.text, mentions: local.mentions ?? [] };
  for (const runId of [...state.runOrder].reverse()) {
    const asked = state.runs[runId]?.asked ?? [];
    const last = asked[asked.length - 1];
    if (last) return { text: last.text, mentions: last.mentions ?? [] };
  }
  return undefined;
}

/** 这段对话里发过的话，按先后，连着重复的并成一条；没有字的（只带附件）不算。输入框按 ↑ 找回用 */
export function promptsOf(timeline: readonly TimelineEntry[]): readonly string[] {
  const texts = timeline.flatMap((entry) =>
    entry.type === 'user' && entry.message.text.trim() ? [entry.message.text] : [],
  );
  return texts.filter((text, index) => text !== texts[index - 1]);
}

export function selectLastUserText(state: ChatState): string | undefined {
  return selectLastUserMessage(state)?.text;
}

/** 这一轮检索用上的条件、撤掉的条件与命中的文档数，回答上方列出来。没用条件也没撤条件时不显示，返回 undefined。 */
export interface RunSearch {
  readonly conditions: readonly string[];
  readonly removed: readonly string[];
  readonly documents: number;
}

export function selectRunSearch(run: RunView): RunSearch | undefined {
  const searches = run.steps.flatMap((s) => (s.search ? [s.search] : []));
  const unique = (pick: (s: SearchSummary) => readonly string[]) => [...new Set(searches.flatMap(pick))];
  const removed = unique((s) => s.removed);
  const conditions = unique((s) => s.conditions).filter((c) => !removed.includes(c));
  if (conditions.length === 0 && removed.length === 0) return undefined;
  return { conditions, removed, documents: unique((s) => s.documents).length };
}

/** 这一轮工具交给界面的卡片，按步骤顺序排；回答正文之后画出来。 */
export function selectRunCards(run: RunView): readonly ResultCard[] {
  return run.steps.flatMap((s) => (s.status === 'done' && s.cards ? s.cards : []));
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 某个时刻：今天的只写几点几分，别的日子带上月日。 */
export function formatClock(time: number, now: Date = new Date()): string {
  const at = new Date(time);
  const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.toDateString() === now.toDateString()
    ? clock
    : `${at.getMonth() + 1}月${at.getDate()}日 ${clock}`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`;
}

/** 执行过程的一行摘要，例如「已完成 4 个步骤 · 用时 38 秒」。preparing 是模型正在写的工具调用（还没开始跑）。 */
export function summarizeProcess(run: RunView, preparing: readonly string[] = []): string {
  const count = run.steps.length;
  const running = run.endedAt === undefined;
  const current = [...run.steps]
    .reverse()
    .find((s) => s.status === 'running' || s.status === 'awaiting-approval');
  if (running) {
    if (current?.status === 'awaiting-approval') return `等待批准：${current.name}`;
    // 审批之外让一轮停下来等人的只有提问（提问不算步骤，见 INTERNAL_TOOLS）
    if (run.status === 'waiting') return '等待你回答';
    // 模型在写工具的参数（例如把整个网页写进 write）：说它在做什么，不是一直「思考中」；
    // 待办、提问这类内部工具不算步骤、没有中文名，不把工具名露出来
    const name = current?.name ?? preparing.filter((tool) => !INTERNAL_TOOLS.has(tool)).at(-1);
    if (name === undefined) return '思考中';
    const label = current ? stepLabel(current) : toolLabel(name);
    return label === name ? `正在执行：${label}` : `正在${label}`;
  }
  const elapsed =
    run.startedAt !== undefined && run.endedAt !== undefined ? run.endedAt - run.startedAt : undefined;
  const head = count > 0 ? `已完成 ${count} 个步骤` : run.thinking.length > 0 ? '已思考' : '已完成';
  const timeText = elapsed !== undefined && elapsed > 0 ? ` · 用时 ${formatDuration(elapsed)}` : '';
  return `${head}${timeText}`;
}

/** 这一轮是否有可展开的执行细节：步骤、说明、问题，或模型的思考（照 ChatGPT，点开能看完整的思考）。 */
export function hasDetails(run: RunView): boolean {
  return run.steps.length > 0 || run.notes.length > 0 || run.problems.length > 0 || run.thinking.length > 0;
}

/** 这一轮是否需要显示执行过程那一行。 */
export function hasProcess(run: RunView): boolean {
  return hasDetails(run) || run.endedAt === undefined;
}

/**
 * 排队栏里「发送中」的那几条：本页排着发出、还没被宿主收进下一轮（排队快照里没有它）、也没回显没被取消的。官方 QueueDock
 * 的 pendingSubmissions（placement queued），收下以后换成快照里那一行。
 */
export function selectQueueSending(state: ChatState): readonly SentMessage[] {
  const queue = queuedIds(state);
  return unechoedSent(state).filter((m) => m.queued === true && !isQueued(m, queue));
}

/**
 * 这段对话当前的计划（输入框上方的待办条）：照官方 dsh-tool-todo 0.4.0-rc.1 的 todos 投影，只看最近这一轮写的整表——
 * 新一轮开始就清掉，这一轮结束后做完的清单仍留着；这一轮没写过是空的
 */
export function selectCurrentTodos(state: ChatState): readonly TodoView[] {
  const last = state.runOrder.at(-1);
  return (last === undefined ? undefined : state.runs[last]?.todos) ?? [];
}
