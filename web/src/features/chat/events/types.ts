/**
 * 对话页的界面状态与事件流帧类型。
 *
 * 业务服务的 /events 推 events.v1（server/src/knowwork_server/conversations/events_v1.py）：
 * SSE id 是 `seq`（一帧投影出的最后一条）或 `seq.i`（同一帧的第 i 条），event 是事件类型，data 是事件 JSON。
 */
import type { PreviewLocate } from '../../preview/locate';
import type { AttachmentChip } from '../../../api/attachments';
import type { Mention } from '../../../api/mentions';

/** 事件在会话里的位置。index 为 Infinity 表示这一帧的最后一条（SSE id 不带小数部分）。 */
export interface Cursor {
  readonly seq: number;
  readonly index: number;
}

export type RunEventType = 'run.started' | 'run.completed' | 'run.failed' | 'run.cancelled' | 'run.waiting';
export type ItemEventType = 'item.started' | 'item.delta' | 'item.updated' | 'item.completed' | 'item.failed';

/** 一条 events.v1 事件（已校验过必需字段）。 */
export interface V1Event {
  readonly type: string;
  readonly seq: number;
  readonly runId: string | null;
  readonly time: number;
  readonly itemId: string | null;
  readonly kind: string | null;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface WireEvent {
  /** 原样的 SSE id，断线续传时作为 Last-Event-ID 交回。 */
  readonly id: string;
  readonly cursor: Cursor;
  readonly event: V1Event;
}

export type EndReasonKind = 'completed' | 'failed' | 'cancelled' | 'max-tokens';

export interface EndReason {
  readonly kind: EndReasonKind;
  /** 只给用户看的说明，不含错误码。 */
  readonly message?: string;
}

export type StepStatus = 'running' | 'awaiting-approval' | 'done' | 'error' | 'rejected';

export interface StepView {
  readonly callId: string;
  readonly kind: 'tool';
  readonly name: string;
  readonly arguments: string;
  readonly status: StepStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
  /** 工具结果的文本预览（截断）。 */
  readonly resultPreview?: string;
  readonly errorReason?: string;
  /** 知识检索的摘要（业务服务按完整结果摘出）：回答上方据此列出检索条件。 */
  readonly search?: SearchSummary;
  /** 工具交给界面的卡片（业务服务 tools/presentation.py 的协议，经 DSH 工具结果的 meta）：回答下方按步骤顺序画出来。 */
  readonly cards?: readonly ResultCard[];
}

export type CardCell = string | number | boolean | null;

export interface TableCardColumn {
  readonly name: string;
  readonly label?: string;
  /** 只管对齐：数字右对齐。 */
  readonly kind?: 'number' | 'text' | 'date';
}

/** 怎么把结果表画成图（工具定的，界面照着画）：横轴 x、数值列 y（一次画一列、可切换）、按 series 分成几条线。都是列名。 */
export interface TableChart {
  readonly type: 'line' | 'bar' | 'pie';
  readonly x: string;
  readonly y: readonly string[];
  readonly series?: string;
  /** 几列数值怎么分组（正好分完 y）：同一组的画在一张图里，组之间在图上面切换；没有时一列一组 */
  readonly groups?: readonly (readonly string[])[];
}

/** 表上哪几列的取值能点着往下钻：点了交给插槽 chat.card.drill 里登记了 name 的组件（扩展的），ref 是它认的编号 */
export interface TableDrill {
  readonly name: string;
  readonly ref: string;
  readonly columns: readonly string[];
}

/** 结果表：前几行与这次结果一共多少行。 */
export interface TableCard {
  readonly type: 'table';
  /** 卡片头的标题（如「销售额 · 按区域」）与它下面一行灰字（如时间范围） */
  readonly title?: string;
  readonly subtitle?: string;
  readonly columns: readonly TableCardColumn[];
  readonly rows: readonly (readonly CardCell[])[];
  readonly rowCount: number;
  /** 结果本身还被截过（超过了查询的行数上限）。 */
  readonly moreRows: boolean;
  /** 能画成图时怎么画；没有就只给表 */
  readonly chart?: TableChart;
  /** 能下钻时哪几列能点 */
  readonly drill?: TableDrill;
  /** 没有数据（工具判断的：一行都没有，或只做了汇总、汇总出来全是空值）：只写一句没有符合条件的数据，不画表和图；
   * 0 行的表也这么画（旧卡片、别的工具没标的） */
  readonly empty?: boolean;
}

/** 出处：一行说明（最前面一个词，如「口径」），点开看明细与代码。 */
export interface ProvenanceCard {
  readonly type: 'provenance';
  readonly label: string;
  readonly text: string;
  readonly items: readonly { readonly name: string; readonly value: string }[];
  readonly code?: string;
  readonly codeLanguage?: string;
  /** 默认展开（例如 AI 临时写的查询，代码是用户核对的依据）。 */
  readonly open: boolean;
  /** 卡片上的操作：name 是扩展在插槽 chat.card.actions 里登记的，ref 原样交给它（例如查询编号）。 */
  readonly actions: readonly CardAction[];
}

export interface CardAction {
  readonly name: string;
  readonly ref: string;
}

/** 几个可以接着问的问题（例如查不了时的换个问法）：点了就在这个对话里问。 */
export interface SuggestionsCard {
  readonly type: 'suggestions';
  readonly title?: string;
  readonly text?: string;
  readonly questions: readonly string[];
}

export type ResultCard = TableCard | ProvenanceCard | SuggestionsCard;

/** 一次知识检索：命中的文档（来源:文档，去重）、用上的条件、用户这一轮撤掉的条件。条件的写法由业务服务给出。 */
export interface SearchSummary {
  readonly documents: readonly string[];
  readonly conditions: readonly string[];
  readonly removed: readonly string[];
}

export type RunStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

export interface RunView {
  readonly runId: string;
  readonly status: RunStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly endReason?: EndReason;
  readonly steps: readonly StepView[];
  /** 执行过程中的说明文字（工具调用之前的那几段模型输出）。 */
  readonly notes: readonly string[];
  /** 模型的思考过程，只在展开执行过程时显示。 */
  readonly thinking: readonly string[];
  /** 回答正文（最后一次工具调用之后的模型输出）。 */
  readonly answer: string;
  /** 执行中出现的问题（已翻译成可读的话）。 */
  readonly problems: readonly string[];
  /** 这一轮里用户发的消息（提问与插话），来自事件流，刷新后仍在。 */
  readonly asked: readonly AskedMessage[];
  /** 执行过程按发生先后排的条目：思考、说明与步骤交错，展开执行过程时按这个顺序显示。 */
  readonly trail: readonly TrailEntry[];
  /** 这一轮 Agent 维护的待办（官方 todo_write 的最新整表）；没写过时为 undefined。 */
  readonly todos?: readonly TodoView[];
  /** 这一轮交付的文件（官方 present），同一路径用最近一次的说明；没交付过时为 undefined。 */
  readonly deliverables?: readonly DeliverableView[];
  /** 不是人发起的一轮由什么发起；人发起的没有。 */
  readonly trigger?: RunTrigger;
}

/** 发起这一轮的不是人：定时任务到点，或后台任务、子 Agent 做完时 Agent 正空闲，官方自己开了一轮。 */
export interface RunTrigger {
  readonly id: string;
  /** 官方消息来源：schedule（定时任务）、tool-jobs（后台任务完成）、subagent-settled（子 Agent 完成） */
  readonly source: string;
  /** 定时任务是任务的提示词，后台任务、子 Agent 是官方的一句摘要（服务端取好的） */
  readonly text: string;
  readonly time: number;
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed';

export interface TodoView {
  readonly content: string;
  readonly status: TodoStatus;
}

export type TrailEntry =
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'note'; readonly text: string }
  | { readonly type: 'step'; readonly callId: string }
  /** 中途向用户提问（编号同 QuestionView.id）：一轮回答在这里切成两段显示（events/segments.ts） */
  | { readonly type: 'question'; readonly id: string };

export interface AskedMessage {
  readonly id: string;
  readonly text: string;
  /** 这条提问带的文件（事件流里宿主写的附件说明，服务端已换成名字与大小）。 */
  readonly attachments?: readonly AttachmentChip[];
  /** 这条提问 @ 的范围与技能（宿主写的 @ 说明块，服务端已取出来）；目录只有路径，重新生成时再展开。 */
  readonly mentions?: readonly Mention[];
}

export type ApprovalStatus = 'pending' | 'allowed' | 'rejected' | 'cancelled';

export interface ApprovalView {
  readonly id: string;
  readonly toolName: string;
  readonly callId?: string;
  readonly reason?: string;
  readonly runId?: string;
  readonly status: ApprovalStatus;
  /** 按「本会话内同类操作不再询问」的授权自动批准的（官方工具自己发起、事先拦不到的那类，见宿主 approval-broker） */
  readonly auto?: boolean;
}

export interface QuestionOptionView {
  readonly label: string;
  readonly description?: string;
}

/** 一个问题（官方 ask_user_question 的词汇）。 */
export interface QuestionItemView {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly detail?: string;
  readonly options: readonly QuestionOptionView[];
  readonly multiSelect: boolean;
}

/** 一题的回答：selected 是选项原标签（回传给后端要一字不差）；单选题填了 custom 时 selected 为空。 */
export interface QuestionAnswerView {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

/**
 * 关闭原因：timeout 等待超时；cancelled 回合取消；interrupted 运行时正常重启时官方把等待中止了；
 * expired 本页提交时后端说问题已结束。四种都不能再在卡片上回答。
 */
export type QuestionClosedReason = 'timeout' | 'cancelled' | 'interrupted' | 'expired';

/** Agent 的一次提问（一批问题），id 是工具调用 id；runId 是提问时的那一轮。 */
export interface QuestionView {
  readonly id: string;
  readonly runId?: string;
  readonly questions: readonly QuestionItemView[];
  readonly status: 'pending' | 'answered' | 'closed';
  /** 前台等待已结束，Agent 先继续了；回答后会开新一轮接着处理。 */
  readonly continued: boolean;
  /** 提出、答上的时间：一轮在提问处切成两段时，各段的用时从这里算 */
  readonly askedAt?: number;
  readonly answeredAt?: number;
  readonly answers?: readonly QuestionAnswerView[];
  readonly closedReason?: QuestionClosedReason;
}

/**
 * 官方 present 交付的一个文件（方案 7.7.3：网页与桌面同一套）：路径照宿主给的原样（服务端会话是 /sessions/<会话>/...，
 * 本机会话是用户电脑上的路径），按路径经对话的来源读。
 */
export interface DeliverableView {
  readonly path: string;
  /** 模型交付时写的说明，卡片上显示；没写时显示文件类型 */
  readonly description?: string;
}

/** 回答里 [n] 的出处：来自 /citations，按编号查。 */
/** 片段里的图：回答里的 [IMG:n:j] 换成第 n 条出处的第 j 张 */
export interface CitationImage {
  /** 站内取图地址（带签名）或 http(s) 地址 */
  readonly url: string;
  readonly caption: string;
}

export interface CitationSource {
  readonly title: string;
  readonly excerpt?: string;
  readonly page?: number;
  readonly url?: string;
  /** 哪个知识源、哪份文档：有引用预览器（插槽 citation.preview）时据此打开预览 */
  readonly sourceId?: string;
  readonly docRef?: string;
  /** 点开时高亮哪里：这一块的几处位置合起来（整块） */
  readonly locate?: PreviewLocate;
  /** 这一块里每处的位置与原文：回答里原样写了某处原文时只标那几处（components/claim.ts） */
  readonly spots?: readonly { readonly locate: PreviewLocate; readonly quote: string }[];
  readonly images?: readonly CitationImage[];
  /** 知识源给的版本提示（例如「可能已有新版《…》」），卡片上照原样显示 */
  readonly versionNote?: string;
}

/**
 * 本页发出的用户消息：事件流里同一条回显之前先摆上（回显到了就合并掉，见 selectors.unechoedSent）。
 * afterRuns 记下发送时已有几轮，用来在时间线里摆到正确位置（重算时也稳定）。
 */
export interface SentMessage {
  readonly localId: string;
  readonly text: string;
  readonly mode: 'followup' | 'steer';
  readonly afterRuns: number;
  readonly status: 'sending' | 'sent';
  /** 回答过程中「完成后发送」的：进对话之前只在排队栏里（发送中、排着），不挂成对话里的气泡 */
  readonly queued?: boolean;
  /** 发送接口返回的消息 id，和事件流里这条消息的 id 是同一个；发出去之前没有 */
  readonly messageId?: string;
  readonly attachments?: readonly AttachmentChip[];
  readonly mentions?: readonly Mention[];
}

/** 用户执行的一条 / 命令（events/commands.ts）：不经模型，不归任何一轮 */
export interface CommandView {
  /** 官方的 commandId（同一条命令的开始与结束共用） */
  readonly id: string;
  readonly name: string;
  /** 名字后面的参数，原样（可能带开头的空格） */
  readonly args?: string;
  readonly status: 'running' | 'success' | 'error';
  /** 命令给人看的结果文字 */
  readonly text?: string;
  readonly time: number;
  /** 执行时已有几轮：时间线上排在这些轮次之后 */
  readonly afterRuns: number;
}

/** 上下文压缩（官方 dsh-compaction，events/compactions.ts）：一次压缩一条，对话里画成一行 */
export interface CompactionView {
  /** 官方的 compactionId */
  readonly id: string;
  /** ended：结束了但没写出摘要（没东西可压），不显示 */
  readonly status: 'running' | 'completed' | 'error' | 'ended';
  /** 压掉了几条历史记录 */
  readonly items?: number;
  /** 压掉的大约多少 token */
  readonly tokens?: number;
  /** 摘要正文（模型从这里往后看的就是它） */
  readonly summary?: string;
  readonly error?: string;
  readonly time: number;
  /** 时间线上排在这么多轮之后 */
  readonly afterRuns: number;
}

/** 长任务目标（官方 dsh-goal，events/goal.ts）：对话里当前的目标，常驻显示在输入框上方 */
export interface GoalView {
  readonly objective: string;
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete';
  /** 卡住的原因（只在 blocked 时有） */
  readonly blockedReason?: string;
  /** 自动接着做了几轮 */
  readonly rounds: number;
  /** 最多自动接着做几轮 */
  readonly maxRounds: number;
  /** 自动续跑开着没有（宿主重启、会话重开后官方先关上）；不知道是 undefined（本机对话没有这个信息） */
  readonly armed?: boolean;
}

export type TimelineEntry =
  | { readonly type: 'user'; readonly message: SentMessage }
  | { readonly type: 'trigger'; readonly trigger: RunTrigger }
  | { readonly type: 'command'; readonly command: CommandView }
  | { readonly type: 'compaction'; readonly compaction: CompactionView }
  | { readonly type: 'run'; readonly runId: string };

export type RunState = 'idle' | 'running' | 'waiting-approval';

/** 排在下一轮的一条消息：编号（和这条消息进对话后的 id 是同一个）与原话 */
export interface QueuedView {
  readonly id: string;
  readonly text: string;
}

/** 一件正在进行（或刚结束）的工作：派出去的子智能体，或放在后台跑的命令（events/work.ts） */
export interface WorkView {
  /** 子智能体是子会话编号，后台任务是官方的任务编号：停止、读输出用它 */
  readonly id: string;
  readonly kind: 'subagent' | 'job';
  /** 子智能体的名字；后台任务是命令 */
  readonly label?: string;
  /** 后台任务：发起它的那次工具调用，标题取它写的说明 */
  readonly callId?: string;
  readonly status: 'running' | 'done' | 'failed' | 'stopped';
  readonly startedAt?: number;
  readonly endedAt?: number;
  /** 子智能体最近调的几个工具，最新的在最后；参数只带短的几项 */
  readonly steps: readonly { readonly name: string; readonly arguments: string }[];
}

export interface ChatState {
  /** 已应用的帧，按位置升序；乱序到达时据此整体重算。 */
  readonly log: readonly WireEvent[];
  /** 已应用的最后位置与它的 SSE id，断线续传从这里接。 */
  readonly last?: Cursor;
  readonly lastId?: string;
  readonly runOrder: readonly string[];
  readonly runs: Readonly<Record<string, RunView>>;
  readonly approvals: readonly ApprovalView[];
  readonly questions: readonly QuestionView[];
  /** 不作为步骤显示的工具调用（提问、待办由卡片与清单展示），它们的结果也不再生成步骤。 */
  readonly internalCalls: readonly string[];
  /** 本页提交回答时后端说已结束的提问；不来自事件流，重算时保留。 */
  readonly expiredQuestions: readonly string[];
  /** 本会话引用目录，按编号查出处；undefined 表示还没拉到（拉到之前不判断编号是否有效）。 */
  readonly citations?: Readonly<Record<number, CitationSource>>;
  /** 当前未结束的轮次。 */
  readonly openRun?: string;
  readonly sent: readonly SentMessage[];
  /** 一轮还在跑时发的、排在收件箱里随停止一起取消的用户消息 id（来自事件流）：它们没进对话，本页对应的那条不再显示 */
  readonly discarded: readonly string[];
  /** 排在下一轮的消息（回答过程中「完成后发送」的，业务服务推的整列快照）：输入框上方的排队栏列它们 */
  readonly queue: readonly QueuedView[];
  /** 子智能体与后台任务，按开始先后；输入框上方列还在跑的 */
  readonly work: readonly WorkView[];
  /** 用户执行的 / 命令（来自事件流） */
  readonly commands: readonly CommandView[];
  /** 上下文压缩（来自事件流） */
  readonly compactions: readonly CompactionView[];
  /** 本页刚执行完、事件还没到的命令；不来自事件流，重算时保留 */
  readonly localCommands: readonly CommandView[];
  /** 当前的长任务目标；没有或清除了是 undefined */
  readonly goal?: GoalView;
  /** 正在逐字输出的那一步（events/live.ts）：片段拼成，不进事件日志，这一步的正式消息到了就清掉。 */
  readonly live?: LiveText;
}

export interface LiveText {
  readonly runId: string;
  readonly step: number;
  readonly text: string;
  /** 这一步模型开始写了哪些工具调用（工具名，按先后）：参数还没写完、工具还没开始跑 */
  readonly tools: readonly string[];
  /** 这一步到目前为止的思考（照 ChatGPT 边想边显示，正文开始后收起） */
  readonly reasoning: string;
}

/** 服务端推来的一个逐字片段：offset 为 0 表示从头替换（快照还带着报过的工具与思考全文）；reasoning 是思考片段，
 * 按 reasoningOffset 接着拼；tool 是模型开始写某个工具调用；done 表示这一步输出结束。 */
export type LivePiece =
  | {
      readonly runId: string;
      readonly step: number;
      readonly offset: number;
      readonly text: string;
      readonly tools?: readonly string[];
      readonly reasoning?: string;
    }
  | {
      readonly runId: string;
      readonly step: number;
      readonly reasoningOffset: number;
      readonly reasoning: string;
    }
  | { readonly runId: string; readonly step: number; readonly tool: string }
  | { readonly runId: string; readonly step: number; readonly done: true };

export type ChatAction =
  | { readonly type: 'wire'; readonly event: WireEvent }
  | { readonly type: 'wire/batch'; readonly events: readonly WireEvent[] }
  | {
      readonly type: 'local/sent';
      readonly localId: string;
      readonly text: string;
      readonly mode: SentMessage['mode'];
      readonly attachments?: readonly AttachmentChip[];
      readonly mentions?: readonly Mention[];
      /** 这段对话有排队栏（执行的一方给了排队操作）：回答过程中「完成后发送」的进排队栏、不挂成气泡 */
      readonly queueable?: boolean;
    }
  | { readonly type: 'local/delivered'; readonly localId: string; readonly messageId?: string }
  | { readonly type: 'local/failed'; readonly localId: string }
  /** 提交回答时后端说问题已结束（宿主重启过等），把卡片标成失效。 */
  | { readonly type: 'local/question-expired'; readonly questionId: string }
  /** 从 /citations 拉到的本会话引用目录，整体替换。 */
  | { readonly type: 'citations/loaded'; readonly citations: Readonly<Record<number, CitationSource>> }
  /** 逐字片段（不来自事件日志）。 */
  | { readonly type: 'live'; readonly live: LivePiece }
  /** 本页刚执行完一条 / 命令（结果当场返回；随后事件流里也会有） */
  | { readonly type: 'local/command'; readonly command: Omit<CommandView, 'afterRuns'> }
  | { readonly type: 'reset' };
