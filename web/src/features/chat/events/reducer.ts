/**
 * 对话事件 reducer：把 events.v1 序列折叠成对话页的界面状态。
 *
 * - 幂等：同一位置的帧重复到达只算一次（断线续传可能重发）。
 * - 乱序：位置早于已应用最后位置的新帧，插回有序日志后整体重算，结果与按序到达一致。
 * - 纯函数：不修改入参，每次返回新对象。
 */
import type { ChatAction, ChatState, Cursor, V1Event, WireEvent } from './types';
import { compareCursor } from './parse';
import {
  onApprovalRequested,
  onApprovalResolved,
  onMessage,
  onProblem,
  onRunEnded,
  onRunStarted,
  onRunWaiting,
  onThinking,
  onToolEnded,
  onToolStarted,
  runFor,
} from './runs';
import { onDeliverables } from './deliverables';
import { onQuestion, onQuestionExpired, onTodos } from './questions';
import { onLive, settleLive } from './live';
import { onCommand, onLocalCommand } from './commands';
import { onGoal } from './goal';
import { onCompaction } from './compactions';
import { onWork } from './work';

export const initialChatState: ChatState = {
  log: [],
  runOrder: [],
  runs: {},
  approvals: [],
  questions: [],
  internalCalls: [],
  expiredQuestions: [],
  sent: [],
  discarded: [],
  queue: [],
  work: [],
  commands: [],
  compactions: [],
  localCommands: [],
};

const ITEM_TYPES = new Set(['item.started', 'item.completed', 'item.failed', 'item.updated']);

function applyApproval(state: ChatState, event: V1Event, itemId: string): ChatState {
  return event.type === 'item.started'
    ? onApprovalRequested(state, event, itemId)
    : onApprovalResolved(state, event, itemId);
}

/** 排队栏的整列快照（业务服务在下一轮收件箱每次变化时推）：照收到的换掉 */
function onQueue(state: ChatState, event: V1Event): ChatState {
  const raw = (event.data as { items?: unknown } | undefined)?.items;
  const queue = Array.isArray(raw)
    ? raw.flatMap((item: unknown) => {
        if (typeof item !== 'object' || item === null) return [];
        const { id, text } = item as Record<string, unknown>;
        return typeof id === 'string' && typeof text === 'string' ? [{ id, text }] : [];
      })
    : [];
  return { ...state, queue };
}

function applyItem(state: ChatState, event: V1Event): ChatState {
  const itemId = event.itemId;
  if (!itemId || !ITEM_TYPES.has(event.type)) return state;
  if (event.kind === 'approval') return applyApproval(state, event, itemId);
  if (event.kind === 'input_request') return onQuestion(state, event, itemId);
  if (event.kind === 'command') return onCommand(state, event, itemId);
  if (event.kind === 'compaction') return onCompaction(state, event, itemId);
  if (event.kind === 'goal') return onGoal(state, event);
  if (event.kind === 'queue') return onQueue(state, event);
  if (event.kind === 'subagent' || event.kind === 'background_job') return onWork(state, event, itemId);
  if (event.kind === 'message' && event.type === 'item.failed') return onDiscarded(state, itemId);
  const runId = runFor(state, event);
  if (!runId) return state;
  switch (event.kind) {
    case 'tool':
      return event.type === 'item.started'
        ? onToolStarted(state, event, runId, itemId)
        : onToolEnded(state, event, runId, itemId);
    case 'message':
      return event.type === 'item.completed' ? onMessage(state, event, runId) : state;
    case 'thinking':
      return event.type === 'item.completed' ? onThinking(state, event, runId) : state;
    case 'error':
      return onProblem(state, event, runId);
    case 'todo':
      return event.type === 'item.updated' ? onTodos(state, event, runId) : state;
    case 'deliverable':
      return event.type === 'item.completed' ? onDeliverables(state, event, runId) : state;
    default:
      return state; // evidence 等后端还没有产出，界面先忽略
  }
}

/** 排着队的用户消息随停止一起取消了（服务端回放收件箱认出来的，events_v1.py 的 _inbox）。 */
function onDiscarded(state: ChatState, messageId: string): ChatState {
  return state.discarded.includes(messageId)
    ? state
    : { ...state, discarded: [...state.discarded, messageId] };
}

/** 应用一帧，不处理位置（由 reduceWire 负责）。 */
export function applyEvent(state: ChatState, wire: WireEvent): ChatState {
  const event = wire.event;
  switch (event.type) {
    case 'run.started':
      return onRunStarted(state, event);
    case 'run.waiting':
      return onRunWaiting(state, event);
    case 'run.completed':
    case 'run.failed':
    case 'run.cancelled':
      return onRunEnded(state, event);
    default:
      return applyItem(state, event);
  }
}

function indexOf(log: readonly WireEvent[], cursor: Cursor): { found: boolean; index: number } {
  let low = 0;
  let high = log.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const order = compareCursor((log[mid] as WireEvent).cursor, cursor);
    if (order === 0) return { found: true, index: mid };
    if (order < 0) low = mid + 1;
    else high = mid;
  }
  return { found: false, index: low };
}

/** 本页自己维护、不来自事件流的字段：重算时原样保留。 */
type Kept = Pick<ChatState, 'sent' | 'citations' | 'expiredQuestions' | 'localCommands'>;

export function rebuild(log: readonly WireEvent[], kept: Kept): ChatState {
  const folded = log.reduce(applyEvent, {
    ...initialChatState,
    sent: kept.sent,
    localCommands: kept.localCommands,
    citations: kept.citations,
    expiredQuestions: kept.expiredQuestions,
  });
  const last = log[log.length - 1];
  return { ...folded, log, last: last?.cursor, lastId: last?.id };
}

export function reduceWire(state: ChatState, wire: WireEvent): ChatState {
  if (!state.last || compareCursor(wire.cursor, state.last) > 0) {
    return { ...applyEvent(state, wire), log: [...state.log, wire], last: wire.cursor, lastId: wire.id };
  }
  const { found, index } = indexOf(state.log, wire.cursor);
  if (found) return state; // 重复帧
  return rebuild([...state.log.slice(0, index), wire, ...state.log.slice(index)], state);
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'wire':
      return settleLive(reduceWire(state, action.event), action.event.event);
    case 'wire/batch':
      return action.events.reduce((s, wire) => settleLive(reduceWire(s, wire), wire.event), state);
    case 'live':
      return onLive(state, action.live);
    case 'local/command':
      return onLocalCommand(state, action.command);
    case 'local/sent': {
      const message = {
        localId: action.localId,
        text: action.text,
        mode: action.mode,
        ...(action.attachments?.length ? { attachments: action.attachments } : {}),
        ...(action.mentions?.length ? { mentions: action.mentions } : {}),
        // 这一轮还开着时「完成后发送」的排在下一轮：这段对话有排队栏（执行的一方给了排队操作）时，进对话之前只在排队栏里
        // （官方 QueueDock），不挂成气泡；没有排队栏的照旧挂着，免得哪儿都看不到
        ...(action.queueable === true && action.mode === 'followup' && state.openRun !== undefined
          ? { queued: true }
          : {}),
      };
      return {
        ...state,
        sent: [...state.sent, { ...message, afterRuns: state.runOrder.length, status: 'sending' }],
      };
    }
    case 'local/delivered':
      return {
        ...state,
        sent: state.sent.map((m) =>
          m.localId === action.localId
            ? { ...m, status: 'sent', ...(action.messageId ? { messageId: action.messageId } : {}) }
            : m,
        ),
      };
    case 'local/failed':
      return { ...state, sent: state.sent.filter((m) => m.localId !== action.localId) };
    case 'local/question-expired':
      return onQuestionExpired(state, action.questionId);
    case 'citations/loaded':
      return { ...state, citations: action.citations };
    case 'reset':
      return initialChatState;
    default:
      return state;
  }
}
