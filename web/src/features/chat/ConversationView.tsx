/**
 * 一个会话的视图：消息列表、运行详情与底部输入框。对话页（ChatPage）和嵌在别的页面里的会话（EmbeddedChat）共用；
 * 给了 answerMode 就按它发消息、不显示回答方式下拉。
 */
import { ConversationPluginsContext, useConversationPlugins } from '../plugins/conversationPlugins';
import type { ChatPresetItem } from '../../slots/registry';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  warmConversation,
  type AnswerMode,
  type QuestionAnswer,
  type SendMode,
} from '../../api/conversations';
import type { SentAttachment } from '../../api/attachments';
import type { Mention } from '../../api/mentions';
import { ownRun, turnOfRun } from '../../api/debug';
import { ApiError, readableError } from '../../api/http';
import { useEmbedMode } from '../embed/embedMode';
import { toast } from '../../ui/toastStore';
import { CONVERSATIONS_KEY } from '../conversations/queries';
import { useMarkRead } from '../conversations/reading';
import { WaitingElsewhere } from '../conversations/WaitingElsewhere';
import { GoalPanel } from './components/GoalPanel';
import { InteractionProvider } from './interaction/context';
import { ComposerSeat } from './interaction/ComposerSeat';
import { QueueBar } from './composer-stack/QueueBar';
import { TodoBar } from './composer-stack/TodoBar';
import { WorkBar } from './composer-stack/WorkBar';
import { Composer, type ComposerDraft } from './components/Composer';
import { ReadOnlyBar } from './components/ReadOnlyBar';
import { FileLinks } from './components/Markdown';
import { TurnRail } from './turns/TurnRail';
import { useComposerInbox } from './editRequest';
import { JumpToLatest } from './components/JumpToLatest';
import { MessageList } from './components/MessageList';
import {
  selectEndedTurn,
  selectFileNames,
  selectLastUserMessage,
  promptsOf,
  selectCurrentTodos,
  selectQueueSending,
  selectRunState,
} from './events/selectors';
import { useConversation, type FirstMessage, type TurnExtras } from './hooks/useConversation';
import { useDiscardedBack, useQueueActionsByUser } from './hooks/useDiscardedBack';
import { useFileLinks } from './hooks/useFileLinks';
import { useToolDoneNotice } from '../plugin-pages/toolDone';
import { useFollowLatest } from './hooks/useFollowLatest';
import { useDraftsEditable } from './hooks/useDraftsEditable';
import { PlaceLabel } from './components/PlaceSelect';
import { useFeedback } from './hooks/useFeedback';
import { resolveMentions } from './mentions/resolve';
import { SERVER_SOURCE, type ConversationSource } from './sources';
import { useGoalOwned } from './goalOwner';
import { useGoalArmed } from './useGoalArmed';
import { useLiveWork } from './useLiveWork';
import { workTitleOf } from './events/work';
import type { WorkView } from './events/types';
import { turnEnded } from './turnEnds';
import { useTimeline } from './turns/useTimeline';
import { slotItems } from '../../slots/registry';

// 运行详情（运行调试视图）不常用，点开时才加载
const RunInspector = lazy(() => import('../debug/RunInspector'));
const WARM_INTERVAL_MS = 60_000;

const CONNECTION_TEXT = {
  connecting: '正在连接…',
  reconnecting: '连接中断，正在重连…',
  failed: '无法加载这个会话',
} as const;

interface Props {
  readonly conversationId: string;
  /** 刚发出的第一条（新建会话的那一页带过来），回显之前先摆上 */
  readonly firstMessage?: FirstMessage;
  readonly answerMode?: AnswerMode;
  /** 这段对话的会话预设（例如创造模式）：回答方式下拉里固定显示它，不能换 */
  readonly preset?: ChatPresetItem;
  /** 输入框的占位文字；正在跑时照样提示「补充要求或下一条消息」 */
  readonly placeholder?: string;
  /** 输入框下面那行小字（见 Composer） */
  readonly footnote?: ReactNode;
  /** 一轮跑完（运行中变回空闲）时调：嵌入的页面据此刷新自己的数据，例如 Agent 刚改了页面上显示的东西 */
  readonly onTurnEnd?: () => void;
  /** 输入框正上方的内容（例如嵌入的页面写「正在看：订单」） */
  readonly above?: ReactNode;
  /** 用户发的每一条（不含插话）发出前过一遍，例如嵌入的页面在开头带上正在看的对象 */
  readonly decorate?: (text: string) => string;
  /** 最上面一行（挂了范围的对话顶部，例如专家的头像与名字），一直在 */
  readonly top?: ReactNode;
  /** 还没问过时摆在输入框上面的一块（开场白、快捷提问），这时它和输入框一起在页面中间；ask 等同在输入框里打了这句发出去 */
  readonly intro?: (ask: (text: string) => void) => ReactNode;
  /** 挂了范围的对话：@ 候选按它的范围取（服务端收窄） */
  readonly scoped?: boolean;
  /** 输入框里显示对话模型下拉（聊天页给，嵌在别的页面里的会话不给） */
  readonly chooseModel?: boolean;
  /** 这段对话在哪执行（sources.ts）：默认业务服务。别处执行的，发消息、停止、审批交给来源，输入框按来源的 limits 置灰，
   *  输入框下面写明在哪执行；读的都是业务服务，反馈、运行详情照常有 */
  readonly source?: ConversationSource;
  /** 输入框接着用的草稿（新对话页点了输入框里的附件、为它建好对话后带过来） */
  readonly initialDraft?: ComposerDraft;
  /** 进来就在编辑器里打开的附件（输入框里还没发出去的，暂存时给的 id） */
  readonly openOnArrival?: string;
  /** 进来就在右边打开的插件（插件页的「使用」带过来）：每次带来是新的一份，打开一次 */
  readonly pluginOnArrival?: { readonly plugin: string };
  /**
   * 嵌在别的页面侧边窄面板里（EmbeddedChat）：消息铺满整宽，右上角的按钮（文件页、展开右侧栏）浮着会压住字，
   * 改成在消息上面单独占一行。聊天页的消息列居中、右边有空，照旧浮着
   */
  readonly compact?: boolean;
}

/**
 * 第一次连接等这么久还没连上才写「正在连接…」：一般几百毫秒就连上（照 ChatGPT，进对话时不提示连接）。
 * 原来一进会话页就先插一行、连上再拿掉，新对话发完第一句进来，刚发的那条会被顶下去再弹回来（2026-11-24 实测下移 26 像素）
 */
const CONNECTING_GRACE_MS = 1000;

/** 连接提示浮在消息区顶上（高度为 0 的贴顶层），出现、消失都不挪动下面的消息；中途断了、连不上马上写 */
function ConnectionNotice({ state, message }: { readonly state: string; readonly message?: string }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (state !== 'connecting') return undefined;
    const timer = setTimeout(() => setLate(true), CONNECTING_GRACE_MS);
    return () => clearTimeout(timer);
  }, [state]);
  if (state === 'connected' || (state === 'connecting' && !late)) return null;
  const base = CONNECTION_TEXT[state as keyof typeof CONNECTION_TEXT];
  if (!base) return null;
  return (
    <div className="kw-connection-float">
      <div className="kw-connection" role="status">
        {state === 'failed' && message ? message : base}
      </div>
    </div>
  );
}

const NO_WORK: readonly WorkView[] = [];

export function ConversationView({
  conversationId,
  firstMessage,
  answerMode,
  preset,
  placeholder,
  footnote,
  onTurnEnd,
  above,
  decorate,
  top,
  intro,
  scoped = false,
  chooseModel = false,
  source = SERVER_SOURCE,
  initialDraft,
  openOnArrival,
  pluginOnArrival,
  compact = false,
}: Props) {
  const server = source.server;
  const feedback = useFeedback(conversationId);
  const client = useQueryClient();
  // 操作交给来源（云端交业务服务，本机交这台电脑），能不能在这里继续也问它；读都走业务服务
  const actions = source.actions;
  // @ 工作文件夹里的文件：只有执行的一方看得到文件夹时有（本机对话）
  const listReferences = source.files?.references;
  const references = useMemo(
    () => (listReferences ? (query: string) => listReferences(conversationId, query) : undefined),
    [listReferences, conversationId],
  );
  const sourceDrop = source.dropFiles;
  const dropFiles = useMemo(
    () => (sourceDrop ? (files: readonly File[]) => sourceDrop(files, conversationId) : undefined),
    [sourceDrop, conversationId],
  );
  const sourcePick = source.pickFiles;
  const pickFiles = useMemo(
    () => (sourcePick ? () => sourcePick(conversationId) : undefined),
    [sourcePick, conversationId],
  );
  const continuing = useQuery({
    queryKey: ['conversations', conversationId, 'continue', source.id],
    queryFn: () => actions.check(conversationId),
    staleTime: Infinity,
  });
  // 问不到能不能在这里继续（例如这台电脑上的本机执行环境没起来）：照不能继续处理，写出原因，不让人发出去才报错
  const blocked = continuing.isError
    ? readableError(continuing.error, '这里暂时不能继续这段对话，请稍后再试')
    : (continuing.data ?? null);
  // 回答里的文件链接：在业务服务上执行的直接读服务端；别处执行的，确认了这里能继续（别的电脑上看本机会话不行）才能点开
  const here = server || (continuing.isSuccess && continuing.data === null);
  // 来源明说这里不能继续（在别的电脑上执行）：只能看，输入框换成说明栏；问不到（执行环境没起来）是一时的，照旧灰掉输入框
  const readOnly = continuing.isSuccess && continuing.data !== null ? continuing.data : null;
  // 消息区跟着最新的；往上翻了就不自动滚、给「回到最新」
  const { ref: scrollRef, atLatest, onScroll: onMessagesScroll, toLatest } = useFollowLatest();
  // 带会话预设的对话（例如创造模式）按智能体答，不看全局选的回答方式
  const { state, connection, connectionMessage, send, cancel, decide, answer, runCommand } = useConversation(
    conversationId,
    firstMessage,
    answerMode ?? (preset ? 'agent' : undefined),
    actions,
  );
  // / 命令：执行的一方能列能执行、这里能继续这段对话时才给输入框（来源给的，云端问业务服务、本机问桌面端）
  const listCommands = actions.commands;
  const commands = useMemo(
    () =>
      listCommands && actions.runCommand && blocked === null
        ? { key: `${source.id}:${conversationId}`, list: () => listCommands(conversationId), run: runCommand }
        : undefined,
    [listCommands, actions.runCommand, blocked, source.id, conversationId, runCommand],
  );
  // 排队操作包一层：自己删掉、插话发走的记下来，随停止取消的才把原文放回输入框
  const { queue: queueActions, handledByUser } = useQueueActionsByUser(actions.queue);
  useDiscardedBack(conversationId, state, handledByUser);
  const running = selectRunState(state) !== 'idle';
  // 排队栏里「发送中」的（本页排着发出、还没被宿主收进下一轮的）
  const queueSending = useMemo(() => selectQueueSending(state), [state]);
  const currentTodos = useMemo(() => selectCurrentTodos(state), [state]);
  // 输入框空着按插话键：把排着的按顺序全部插话发送（照官方）；某条已经发出去的跳过，失败的提示一次
  const queuedIds = useMemo(() => state.queue.map((item) => item.id), [state.queue]);
  const steerQueue = useCallback(() => {
    if (queueActions === undefined) return;
    void (async () => {
      for (const id of queuedIds) {
        try {
          await queueActions.steer(conversationId, id);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) continue;
          toast.error(readableError(error, '插话发送失败，请重试'));
          return;
        }
      }
    })();
  }, [conversationId, queueActions, queuedIds]);
  const resumeQueue = useMemo(
    () => (queueActions ? () => queueActions.resume(conversationId) : undefined),
    [conversationId, queueActions],
  );
  const goalArmed = useGoalArmed(source.id, conversationId, state.goal, actions.goalArmed, running);
  const goalOwned = useGoalOwned(conversationId);
  // 正在进行的工作：这里不能操作的对话（在别的电脑上执行）没法核对还在不在，只在这一轮进行中照事件显示
  const workActions = readOnly === null ? actions.work : undefined;
  const liveWork = useLiveWork(source.id, conversationId, state.work, workActions);
  const shownWork = workActions || running ? liveWork : NO_WORK;
  const workTitle = useCallback((item: WorkView) => workTitleOf(state, item), [state]);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) {
      onTurnEnd?.();
      // 对话标题以官方为准：官方按第一句话、再用模型起标题，业务服务同步过来，一轮结束时一般已经到了，刷新列表与标题
      void client.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      // 也按对话通知扩展的来源（例如云端在线编辑一轮结束查改动，turnEnds.ts）
      turnEnded(conversationId);
    }
    wasRunning.current = running;
  }, [running, onTurnEnd, conversationId, client]);
  const [inspecting, setInspecting] = useState<number>();
  // 加了附件就预热（宿主上的对话、沙箱容器空闲半小时会被回收），一分钟内只预热一次；结果不用管
  const warmedAt = useRef(0);
  const warm = useCallback(() => {
    if (!server) return;
    const now = Date.now();
    if (now - warmedAt.current < WARM_INTERVAL_MS) return;
    warmedAt.current = now;
    void warmConversation(conversationId).catch(() => undefined);
  }, [conversationId, server]);
  // 页面上出现了文件就提前起编辑器（来源给了的话），点开时不用等它起来：对话里的附件、交付的文件，输入框里刚加的附件
  const prewarm = source.files?.prewarm;
  const onAttach = useCallback(
    (names: readonly string[]) => {
      warm();
      prewarm?.(names);
    },
    [warm, prewarm],
  );
  const fileNames = selectFileNames(state).join('\n');
  useEffect(() => {
    if (fileNames) prewarm?.(fileNames.split('\n'));
  }, [fileNames, prewarm]);
  const onInspect = useCallback((runId: string) => setInspecting(turnOfRun(runId)), []);
  // 网页嵌入页不看运行详情（embedMode.ts）
  const embedMode = useEmbedMode();
  const embedInspect = embedMode.inspect;
  // 侧栏的「没看过」：看着的对话标已读（网页嵌入页没有侧栏，不标）
  useMarkRead(conversationId, selectEndedTurn(state), embedInspect);
  const canInspect = embedInspect;

  const deliver = useCallback(
    async (text: string, mode: SendMode, extras: TurnExtras = {}) => {
      await send(text, mode, extras);
      void client.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    },
    [send, client],
  );
  const onSend = useCallback(
    (text: string, mode: SendMode, attachments: readonly SentAttachment[], mentions: readonly Mention[]) =>
      running
        ? deliver(text, mode, { attachments, mentions })
        : deliver(decorate ? decorate(text) : text, 'followup', { attachments, mentions }),
    [deliver, running, decorate],
  );
  // 用同一个问题重新回答（重新生成、撤掉检索条件）：那一问 @ 的东西照原样带上，不然就悄悄放宽成全部知识库
  const answerAgain = useCallback(
    async (dropped: readonly string[] = []) => {
      const last = selectLastUserMessage(state);
      if (!last) return;
      const mentions = await resolveMentions(client, last.mentions);
      await deliver(last.text, 'followup', { mentions, dropped });
    },
    [client, deliver, state],
  );
  const onRegenerate = useCallback(() => {
    answerAgain().catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : '没能重新生成，请稍后重试');
    });
  }, [answerAgain]);
  // 回答上方撤掉检索条件：同一个问题重新回答，这一轮检索时去掉这些条件
  const onDropConditions = useCallback(
    (dropped: readonly string[]) => {
      answerAgain(dropped).catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : '没能重新回答，请稍后重试');
      });
    },
    [answerAgain],
  );
  // 审批卡片（官方，在输入框的位置）：失败时提示并抛出，卡片回到可点
  const onDecide = useCallback(
    async (approvalId: string, allow: boolean, remember: boolean) => {
      try {
        await decide(approvalId, allow, remember);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '审批没能提交，请稍后重试');
        throw error;
      }
    },
    [decide],
  );
  const interaction = useMemo(
    () => ({ conversationId, interactive: readOnly === null }),
    [conversationId, readOnly],
  );
  const onAnswer = useCallback(
    async (questionId: string, answers: readonly QuestionAnswer[]) => {
      try {
        await answer(questionId, answers);
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '回答没能提交，请稍后重试');
        return false;
      }
    },
    [answer],
  );
  useToolDoneNotice(state);
  const plugins = useConversationPlugins(conversationId, actions, state, here);
  const fileLinks = useFileLinks(conversationId, here ? source.files : undefined, true);
  // 输入框里还没发出去的附件：这里开着在线编辑才点得开，点了建副本、在编辑器里打开，不用先发一句话
  const draftsEditable = useDraftsEditable(here ? source.files : undefined);
  const openAttachment = fileLinks.opener?.openAttachment;
  const onOpenDraft = useMemo(
    () =>
      draftsEditable && openAttachment
        ? (attachmentId: string) => openAttachment({ attachmentId })
        : undefined,
    [draftsEditable, openAttachment],
  );
  // 新对话页为输入框里的附件建好对话带过来的：进来就打开，只打开一次
  const arrivalOpened = useRef(false);
  useEffect(() => {
    if (openOnArrival === undefined || !openAttachment || arrivalOpened.current) return;
    arrivalOpened.current = true;
    openAttachment({ attachmentId: openOnArrival });
  }, [openOnArrival, openAttachment]);
  // 插件页「使用」带过来的：它在这段对话里、页面也加载好了就打开，带来一次打开一次
  const pluginOpened = useRef<{ readonly plugin: string }>(undefined);
  useEffect(() => {
    if (!pluginOnArrival || pluginOpened.current === pluginOnArrival) return;
    const open = plugins?.paneOpener(pluginOnArrival.plugin);
    if (open === undefined) return;
    pluginOpened.current = pluginOnArrival;
    open();
  }, [pluginOnArrival, plugins]);

  const empty = connection === 'connected' && !running && selectLastUserMessage(state) === undefined;
  const ask = useCallback((text: string) => void onSend(text, 'followup', [], []), [onSend]);
  const quote = useComposerInbox((inbox) => inbox.quote);
  const onQuote = useCallback((text: string) => quote(conversationId, text), [quote, conversationId]);
  const timeline = useTimeline(state);
  const prompts = useMemo(() => promptsOf(timeline.map(({ entry }) => entry)), [timeline]);
  const opening = empty && intro !== undefined;
  // 有开场时开场和输入框一起居中（kw-chat-intro）；问过以后照常消息在上、输入框贴底，输入框在树里的位置不变、不会重新挂载
  // 外面一层左右两栏：能编辑的文件打开时编辑区并排在右边、只开文件面板时右边是一栏目录树（useFileLinks 的 pane）。这层一直在，对话这一栏在树里的位置不变，
  // 开关编辑区时输入框不重新挂载（草稿不丢）
  return (
    <div className="kw-chat-split">
      <div
        className={['kw-chat', opening ? 'kw-chat-intro' : '', compact ? 'kw-chat-compact' : '']
          .filter(Boolean)
          .join(' ')}
      >
        {fileLinks.tools ? <div className="kw-chat-tools">{fileLinks.tools}</div> : null}
        {top}
        {/* 放在文件链接的范围里：扩展画的东西里提到这段对话的文件（例如扩展的运行里每一步的产出）也能点开预览 */}
        <FileLinks opener={fileLinks.opener}>
          {/* 和消息列同宽居中（同 kw-chat-scope）：占满整栏的话右端会被右上角浮着的按钮压住 */}
          <div className="kw-chat-top">
            {slotItems('chat.top').map(({ Component }, index) => (
              <Component key={index} conversationId={conversationId} running={running} />
            ))}
          </div>
        </FileLinks>
        <div
          className="kw-chat-scroll"
          data-conversation-scroll=""
          ref={scrollRef}
          onScroll={onMessagesScroll}
        >
          <TurnRail state={state} scrollRef={scrollRef} />
          <ConnectionNotice state={connection} message={connectionMessage} />
          {opening ? intro(ask) : null}
          <ConversationPluginsContext.Provider value={plugins}>
            <FileLinks opener={fileLinks.opener}>
              <InteractionProvider value={interaction}>
                <MessageList
                  state={state}
                  // 这里不能继续这段对话（在别的电脑上执行）：只能看，不给重新回答
                  onRegenerate={blocked === null ? onRegenerate : undefined}
                  onDropConditions={blocked === null ? onDropConditions : undefined}
                  onInspect={canInspect ? onInspect : undefined}
                  feedback={feedback}
                  onAsk={ask}
                  onQuote={blocked === null ? onQuote : undefined}
                  follow={atLatest}
                />
              </InteractionProvider>
            </FileLinks>
          </ConversationPluginsContext.Provider>
        </div>
        {fileLinks.preview}
        {inspecting !== undefined ? (
          <Suspense fallback={null}>
            <RunInspector
              source={ownRun(conversationId)}
              turn={inspecting}
              onClose={() => setInspecting(undefined)}
            />
          </Suspense>
        ) : null}
        <div className="kw-composer-dock">
          {atLatest ? null : <JumpToLatest onClick={toLatest} />}
          {embedInspect ? <WaitingElsewhere currentId={conversationId} /> : null}
          {above}
          {/* 输入框的位置：有等你回应的提问、审批时，照官方由卡片接管（输入框和上方的目标条隐藏不卸载） */}
          <ComposerSeat
            conversationId={conversationId}
            state={state}
            interactive={readOnly === null}
            rememberable={actions.remembersApprovals === true}
            onAnswer={onAnswer}
            countdown={actions.questionCountdown}
            decide={onDecide}
          >
            {/* 正在进行的工作：子智能体、后台任务，有在跑的才出现 */}
            <WorkBar
              conversationId={conversationId}
              work={shownWork}
              titleOf={workTitle}
              actions={workActions}
            />
            {/* 输入框上方照官方从上到下：待办 → 目标 → 排队。待办条是这段对话当前的计划（官方 TodoPanel） */}
            <TodoBar todos={currentTodos} />
            {/* 长任务目标的进度（照官方：进行中、已暂停、受阻才显示，做完收起）：按钮执行的是 /goal 命令，能在这里继续这段对话时才给；
              扩展接管了这段对话的进度显示（插槽 chat.goal）的不显示 */}
            {state.goal && state.goal.phase !== 'complete' && !goalOwned ? (
              <GoalPanel
                goal={goalArmed === undefined ? state.goal : { ...state.goal, armed: goalArmed }}
                run={commands?.run}
              />
            ) : null}
            {/* 排队栏（照官方 QueueDock）：回答过程中「完成后发送」排在下一轮的消息，能改、能删、能插话发送 */}
            {readOnly === null && queueActions ? (
              <QueueBar
                conversationId={conversationId}
                queue={state.queue}
                sending={queueSending}
                running={running}
                actions={queueActions}
              />
            ) : null}
            {readOnly !== null ? (
              <ReadOnlyBar reason={readOnly} footnote={footnote ?? source.footnote} />
            ) : (
              <Composer
                running={running}
                queued={queueActions ? state.queue.length : 0}
                onSteerQueue={queueActions ? steerQueue : undefined}
                onResumeQueue={resumeQueue}
                onSend={onSend}
                onStop={cancel}
                initialMentions={initialDraft?.mentions ?? firstMessage?.mentions}
                initialDraft={initialDraft}
                onOpenDraft={blocked === null ? onOpenDraft : undefined}
                disabled={connection === 'failed' || blocked !== null}
                answerMode={answerMode}
                limits={source.limits}
                {...(preset ? { preset: { items: [preset], value: preset.key } } : {})}
                {...(plugins ? { plugins } : {})}
                below={
                  server ? undefined : (
                    <div className="kw-place-row">
                      <PlaceLabel source={source} />
                      {source.Controls && blocked === null ? (
                        <source.Controls conversationId={conversationId} />
                      ) : null}
                    </div>
                  )
                }
                placeholder={blocked ?? (running ? undefined : placeholder)}
                footnote={footnote ?? source.footnote}
                conversationId={conversationId}
                mentionScope={scoped ? { conversationId } : undefined}
                fileReferences={references}
                dropFiles={blocked === null ? dropFiles : undefined}
                pickFiles={blocked === null ? pickFiles : undefined}
                commands={commands}
                // 嵌入页发出前会在开头加上正在看的对象，找回来再发会加两遍，不给
                prompts={decorate ? undefined : prompts}
                onAttach={onAttach}
                chooseModel={chooseModel}
              />
            )}
          </ComposerSeat>
        </div>
      </div>
      {fileLinks.pane}
    </div>
  );
}
