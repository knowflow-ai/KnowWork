/**
 * 对话页：居中单栏消息列表 + 底部输入框。没有会话 id 时是新对话的欢迎页。
 * 对话都在业务服务里、都在 /chat/<编号>。在哪执行由来源定（sources.ts）：新对话页在输入框下面选（照 ChatGPT、Claude 的桌面端，
 * 默认云端，只有云端可选时不显示）；会话页按这段对话自己的 source 字段——它只决定发消息、停止、审批交给谁，读的都是业务服务。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, useParams } from 'react-router';
import { chipsOf, type SentAttachment } from '../../api/attachments';
import type { Mention } from '../../api/mentions';
import { readableError } from '../../api/http';
import {
  getConversation,
  getConversationScope,
  type AnswerMode,
  type ConversationScope,
} from '../../api/conversations';
import { currentAnswerMode, effectiveAnswerMode, useAnswerMode } from '../../stores/answerMode';
import { NEW_CHAT, useChatModel } from '../../stores/chatModel';
import { slotItems, type ChatPresetItem } from '../../slots/registry';
import { toast } from '../../ui/toastStore';
import { CONVERSATIONS_KEY } from '../conversations/queries';
import { useNewChatPlugins } from '../plugins/newChatMenu';
import { startPluginConversation } from '../plugins/newConversation';
import { Composer, DEFAULT_FOOTNOTE, type ComposerDraft } from './components/Composer';
import { useDraftsEditable } from './hooks/useDraftsEditable';
import { MessageList } from './components/MessageList';
import { ConversationView } from './ConversationView';
import { chatReducer, initialChatState } from './events/reducer';
import type { ChatState } from './events/types';
import type { FirstMessage } from './hooks/useConversation';
import { useFileLinks } from './hooks/useFileLinks';
import { useStartDraft, useStartPlace } from './hooks/useStartPlace';
import { useChatPresets } from './presets';
import { SERVER_SOURCE, sourceOf, type ConversationSource } from './sources';

// 对话还在建时那条消息底下没有审批、提问、重新生成可点
const noop = () => undefined;
/** 没有空白对话时文件面板那套的占位编号（来源的文件也不给，什么都不列） */
const NO_DRAFT = '';

interface NavigationState {
  readonly firstMessage?: FirstMessage;
  /** 刚建的对话在哪执行（新对话页带过来，省得会话页再问一次才知道操作交给谁） */
  readonly source?: string;
  /** 新对话页点了输入框里的附件：为它建好对话后，输入框里的草稿（字、附件、@）带过来接着用 */
  readonly draft?: ComposerDraft;
  /** 同上：进来就在编辑器里打开的那个附件（暂存时给的 id） */
  readonly openAttachment?: string;
  /** 刚建的对话的会话预设（新对话页带过来，省得再问一次） */
  readonly preset?: string;
  /** 插件页的「使用」：进来就在右边打开这个插件（编号） */
  readonly openPlugin?: { readonly plugin: string };
}

/**
 * 从别的页面带着回答方式和 @ 进新对话（例如数据源页的「去问」：问数 + @ 这个数据源）：
 * navigate('/chat', { state: { answerMode, mentions } })。回答方式照常是全局的选择，进来就换过去。
 * text 是先放进输入框的一句话（例如插件页扩展的「创建插件」：「帮我做一个插件：」），用户接着写完再发。
 * preset 是会话预设（例如造插件的创造模式）：回答方式下拉里先选上它，建对话时带上；在哪执行由新对话页当前选的定，
 * 那里用不了（扩展的 available 说不行）就不选。
 */
export interface NewChatState {
  readonly answerMode?: AnswerMode;
  readonly mentions?: readonly Mention[];
  readonly text?: string;
  readonly preset?: string;
  /** 能发了就建一段空对话、在右边打开这个插件（插件页的「使用」）：本机要先有工作文件夹，没选的等选好 */
  readonly openPlugin?: { readonly plugin: string };
}

// PTC 是智能体的执行方式，由服务端决定。已有会话固定显示智能体，不能切到快速问答。
const ptc: ChatPresetItem = { key: 'kw-ptc', label: '智能体', description: '在会话沙箱内编写程序并调用工具' };
function presetItem(key: string | undefined) {
  if (key === ptc.key) return ptc;
  return key ? slotItems('chat.presets').find((item) => item.key === key) : undefined;
}

function NewChat() {
  // 按了发送、对话还在建：标题那块换成刚发的这条和「思考中」，建好跳到对话页接着显示；建不成就换回来（输入框放回文字）
  const [pending, setPending] = useState<ChatState | null>(null);
  // 在哪执行（和扩展的新对话页共用）：来源说还不能发（例如还没选工作文件夹）时输入框不可用，占位文字写原因
  const place = useStartPlace(pending !== null);
  const { source, blocker, below } = place;
  const sourceDrop = source.dropFiles;
  const dropFiles = useMemo(
    () => (sourceDrop ? (files: readonly File[]) => sourceDrop(files, null) : undefined),
    [sourceDrop],
  );
  const sourcePick = source.pickFiles;
  const pickFiles = useMemo(() => (sourcePick ? () => sourcePick(null) : undefined), [sourcePick]);
  const navigate = useNavigate();
  const client = useQueryClient();
  const location = useLocation();
  const preset = location.state as NewChatState | null;
  // 会话预设（例如创造模式）：回答方式下拉里的一项，入口带进来的先选上，换进来一次（location.key）重新按它选。
  // 能不能用按在哪执行问（云端、本机各有各的条件），建对话时交给来源，云端、本机都写进开会话的合同
  const presets = useChatPresets(source.server);
  const [chosenPreset, setChosenPreset] = useState<{ key: string; value?: string }>(() => ({
    key: location.key,
    ...(preset?.preset ? { value: preset.preset } : {}),
  }));
  const presetFromRoute = chosenPreset.key === location.key ? chosenPreset.value : preset?.preset;
  const sessionPreset = presets.some((item) => item.key === presetFromRoute) ? presetFromRoute : undefined;
  const presetLabel = presetItem(sessionPreset);
  // 新对话页备着的空白对话（照 DSH 官方新会话先有会话，方案 7.7.4）：本机定了文件夹就有。右上角「文件」与文件面板、
  // @ 工作文件夹、文件右键「添加到对话」、「+」里这台电脑上的插件都按它，开始时在它上面开始
  const draft = useStartDraft(place, sessionPreset);
  const fileLinks = useFileLinks(draft ?? NO_DRAFT, draft !== null ? source.files : undefined);
  const listReferences = source.files?.references;
  const references = useMemo(
    () => (draft !== null && listReferences ? (query: string) => listReferences(draft, query) : undefined),
    [draft, listReferences],
  );
  const onDraft = draft !== null ? { draft } : {};
  const choosePreset = (value: string | undefined) =>
    setChosenPreset({ key: location.key, ...(value ? { value } : {}) });
  const setMode = useAnswerMode((s) => s.setMode);
  const mode = useAnswerMode((s) => effectiveAnswerMode(s.mode, s.options));
  const presetMode = preset?.answerMode;
  useEffect(() => {
    if (presetMode) setMode(presetMode);
  }, [location.key, presetMode, setMode]);
  const start = async (
    text: string,
    attachments: readonly SentAttachment[],
    mentions: readonly Mention[],
  ) => {
    setPending(
      chatReducer(initialChatState, {
        type: 'local/sent',
        localId: 'new-chat',
        text,
        mode: 'followup',
        attachments: chipsOf(attachments),
        mentions,
      }),
    );
    try {
      const {
        id,
        firstMessage,
        preset: selected = sessionPreset,
      } = await source.start({
        text,
        attachments,
        mentions,
        answerMode: source.limits?.answerMode?.value ?? currentAnswerMode(),
        ...(sessionPreset ? { preset: sessionPreset } : {}),
        ...onDraft,
      });
      void client.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      // 新对话页上选的模型带到这段对话：首条消息就用它（在哪执行都一样，本机宿主不认识时桌面端会问业务服务要清单）
      useChatModel.getState().carry(NEW_CHAT, id);
      // 事件流从头回放，进入会话页后能看到回答；首条消息由本页带过去，回显之前先摆上。@ 也带过去，输入框接着用
      navigate(`/chat/${encodeURIComponent(id)}`, {
        state: {
          firstMessage,
          source: source.id,
          ...(selected ? { preset: selected } : {}),
        } satisfies NavigationState,
      });
    } catch (error) {
      setPending(null);
      throw new Error(readableError(error, '没能新建对话，请稍后重试'));
    }
  };

  // 输入框里能编辑的附件直接进编辑器，不用先打一句话发出去：先建一段空对话（标题用文件名），带着输入框里的草稿进会话页，
  // 那边进来就建副本、打开编辑器。只在云端、开着在线编辑时给点，开不了时不白建对话
  const draftsEditable = useDraftsEditable(source.server ? source.files : undefined);
  const opening = useRef(false);
  const openDraft = async (attachmentId: string, draft: ComposerDraft) => {
    if (opening.current) return;
    opening.current = true;
    const name = draft.attachments.find((item) => item.id === attachmentId)?.name ?? '';
    try {
      const { id, preset: selected } = await source.start({
        text: name,
        attachments: [],
        mentions: draft.mentions,
        answerMode: source.limits?.answerMode?.value ?? currentAnswerMode(),
        blank: true,
      });
      void client.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      useChatModel.getState().carry(NEW_CHAT, id);
      navigate(`/chat/${encodeURIComponent(id)}`, {
        state: {
          source: source.id,
          draft,
          openAttachment: attachmentId,
          ...(selected ? { preset: selected } : {}),
        } satisfies NavigationState,
      });
    } catch (error) {
      opening.current = false;
      toast.error(readableError(error, '没能新建对话，请稍后重试'));
    }
  };

  const canStart = (source.server || draft !== null) && blocker === null;
  const plugins = useNewChatPlugins(canStart, source.server ? undefined : (draft ?? undefined));
  // 带着要打开的插件进来的（插件页的「使用」）：右侧标签挂在对话上，先建一段空对话（标题用插件的名字），云端的再预热。
  // 一次进来只开一次；替换掉这一条历史，返回时不会又开一段。这期间输入框写正在打开哪个
  const [openingPlugin, setOpeningPlugin] = useState<string | null>(null);
  const openPlugin = async (target: { readonly plugin: string }, title: string): Promise<void> => {
    if (opening.current) return;
    opening.current = true;
    setOpeningPlugin(title);
    try {
      const create = () =>
        source.start({
          text: title,
          attachments: [],
          mentions: [],
          answerMode: source.limits?.answerMode?.value ?? currentAnswerMode(),
          blank: true,
          ...(sessionPreset ? { preset: sessionPreset } : {}),
          ...onDraft,
        });
      const { id, preset: selected = sessionPreset } = source.server
        ? await startPluginConversation(create)
        : await create();
      void client.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      useChatModel.getState().carry(NEW_CHAT, id);
      navigate(`/chat/${encodeURIComponent(id)}`, {
        state: {
          source: source.id,
          openPlugin: target,
          ...(selected ? { preset: selected } : {}),
        } satisfies NavigationState,
        replace: true,
      });
    } catch (error) {
      opening.current = false;
      setOpeningPlugin(null);
      toast.error(readableError(error, '没能打开这个插件，请稍后重试'));
    }
  };
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    const target = preset?.openPlugin;
    if (!target || openedFor.current === location.key) return undefined;
    const found = plugins.find((plugin) => plugin.id === target.plugin);
    if (!found) return undefined;
    const timer = setTimeout(() => {
      openedFor.current = location.key;
      void openPlugin(target, found.title);
    }, 0);
    return () => clearTimeout(timer);
  });

  // 新对话页的 / 命令：按自己开着的插件列（来源给的）；回车就建对话（本机在空白对话上开始）、执行它，再进会话页
  const newCommands = source.newCommands;
  const commands = useMemo(
    () =>
      newCommands
        ? {
            key: `new:${source.id}`,
            list: newCommands,
            run: async (line: string) => {
              setPending(
                chatReducer(initialChatState, {
                  type: 'local/sent',
                  localId: 'new-chat',
                  text: line,
                  mode: 'followup',
                }),
              );
              try {
                const { id, preset: selected } = await source.start({
                  text: '',
                  attachments: [],
                  mentions: [],
                  answerMode: source.limits?.answerMode?.value ?? currentAnswerMode(),
                  command: line,
                  ...(draft !== null ? { draft } : {}),
                });
                void client.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
                navigate(`/chat/${encodeURIComponent(id)}`, {
                  state: {
                    source: source.id,
                    ...(selected ? { preset: selected } : {}),
                  } satisfies NavigationState,
                });
              } catch (error) {
                setPending(null);
                throw new Error(readableError(error, '命令没能执行，请稍后重试'));
              }
            },
          }
        : undefined,
    [newCommands, source, client, navigate, draft],
  );

  // 按了发送：换成和会话页一样的样子（消息在上、输入框贴底），建好再进会话页。输入框在树里的位置两种样子都一样，
  // 不会被重新挂载：发送失败时它还能把文字和附件放回来
  // 外面一层左右两栏同会话页：有空白对话时右上角「文件」开文件面板，点文件在右边打开
  return (
    <div className="kw-chat-split">
      <div className="kw-chat">
        {fileLinks.tools ? <div className="kw-chat-tools">{fileLinks.tools}</div> : null}
        <div className={pending ? 'kw-chat-starting' : 'kw-chat-welcome'}>
          {pending ? (
            <div className="kw-chat-scroll">
              <MessageList state={pending} onRegenerate={noop} />
            </div>
          ) : (
            <h1>{source.welcome ?? '有什么可以帮你？'}</h1>
          )}
          <div className="kw-composer-dock">
            {/* 换一次带进来的 @ 就重新摆一次（同在新对话页时再点「去问」也算）。换执行位置不重新挂载输入框：打的字和附件都留着 */}
            <Composer
              key={location.key}
              chooseModel
              running={false}
              initialMentions={preset?.mentions}
              {...(preset?.text
                ? { initialDraft: { text: preset.text, attachments: [], mentions: [] } }
                : {})}
              limits={source.limits}
              disabled={blocker !== null || openingPlugin !== null}
              placeholder={
                blocker ??
                (openingPlugin !== null ? `正在打开「${openingPlugin}」…` : presetLabel?.placeholder)
              }
              {...(presets.length > 0
                ? {
                    preset: {
                      items: presets,
                      ...(sessionPreset ? { value: sessionPreset } : {}),
                      onChange: choosePreset,
                    },
                  }
                : {})}
              footnote={source.footnote}
              below={below}
              dropFiles={dropFiles}
              pickFiles={pickFiles}
              fileReferences={references}
              {...(draft !== null ? { draftConversation: draft } : {})}
              onSend={(text, _mode, attachments, mentions) => start(text, attachments, mentions)}
              // 输入框里加了能在线编辑的附件就提前起编辑器，点开时不用等（来源给了的话）
              onAttach={source.files?.prewarm}
              commands={commands}
              onOpenDraft={
                draftsEditable && blocker === null ? (id, draft) => void openDraft(id, draft) : undefined
              }
              plugins={{ plugins }}
            />
          </div>
          {/* 扩展的建议问题这类：点了就照这句、带着它给的 @ 开一个新对话（服务端会话才有） */}
          {(pending || !source.server ? [] : slotItems('chat.welcome')).map(({ Component }, index) => (
            <Component
              key={index}
              answerMode={mode}
              ask={(text, mentions) =>
                void start(text, [], mentions).catch((error: unknown) =>
                  toast.error(error instanceof Error ? error.message : '没能新建对话，请稍后重试'),
                )
              }
            />
          ))}
        </div>
        {fileLinks.preview}
      </div>
      {fileLinks.pane}
    </div>
  );
}

/** 挂了范围的对话：顶部、开场、输入框下面那行字由扩展画（chat.scope），没登记顶部时只写范围的名字；占位文字写「问 xx…」。 */
function scopeParts(conversationId: string, scope: ConversationScope) {
  const items = slotItems('chat.scope');
  const bars = items.flatMap(({ Bar }) => (Bar ? [Bar] : []));
  const intros = items.flatMap(({ Intro }) => (Intro ? [Intro] : []));
  const notes = items.flatMap(({ Footnote }) => (Footnote ? [Footnote] : []));
  return {
    scoped: true,
    placeholder: `问${scope.label}…`,
    top: bars.length ? (
      bars.map((Bar, index) => <Bar key={index} conversationId={conversationId} label={scope.label} />)
    ) : (
      <div className="kw-chat-scope">{scope.label}</div>
    ),
    intro: intros.length
      ? (ask: (text: string) => void) =>
          intros.map((Intro, index) => <Intro key={index} conversationId={conversationId} ask={ask} />)
      : undefined,
    footnote: notes.length
      ? notes.map((Footnote, index) => (
          <Footnote key={index} conversationId={conversationId} fallback={DEFAULT_FOOTNOTE} />
        ))
      : undefined,
  };
}

/** 还不知道在哪执行时：收发照业务服务处理（见 ExistingChat），文件先不给 */
const PENDING_SOURCE: ConversationSource = { ...SERVER_SOURCE, files: undefined };

function ExistingChat({ conversationId }: { readonly conversationId: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const arrived = location.state as NavigationState | null;
  const firstMessage = arrived?.firstMessage;
  // 新对话页带来的草稿和要打开的附件只用一次：先记下，再从历史记录里拿掉，刷新页面不会把发过的附件又摆回输入框
  const [carried] = useState(() => ({
    draft: arrived?.draft,
    open: arrived?.openAttachment,
  }));
  // 要打开的插件不止进来那一次：人已经在这段对话里，从侧栏点固定的插件会带着它再跳到这里（每次是新的一份）
  const [plugin, setPlugin] = useState(arrived?.openPlugin);
  if (arrived?.openPlugin && arrived.openPlugin !== plugin) setPlugin(arrived.openPlugin);
  useEffect(() => {
    if (
      !arrived ||
      (arrived.draft === undefined &&
        arrived.openAttachment === undefined &&
        arrived.openPlugin === undefined)
    )
      return;
    navigate(location.pathname, {
      replace: true,
      state: {
        firstMessage: arrived.firstMessage,
        source: arrived.source,
        ...(arrived.preset ? { preset: arrived.preset } : {}),
      } satisfies NavigationState,
    });
  }, [arrived, location.pathname, navigate]);
  // 这段对话在哪执行：刚建的由新对话页带过来，别的问业务服务。还不知道（或问不到）时按业务服务处理：读的本来就是它，
  // 这一小会儿里真发了消息，在别处执行的对话业务服务会拒绝并说明原因
  const known = useQuery({
    queryKey: ['conversations', conversationId, 'summary'],
    queryFn: () => getConversation(conversationId),
    staleTime: Infinity,
    enabled: arrived?.source === undefined,
  });
  const sourceId = arrived?.source ?? known.data?.source;
  const presetLabel = presetItem(arrived?.preset ?? known.data?.preset);
  // 文件这类按执行位置走的能力等确认了在哪执行再给：不然在别处执行的对话里，文件链接会先按业务服务点得开
  const sourceKnown = arrived?.source !== undefined || known.isFetched;
  const source = sourceKnown ? sourceOf(sourceId) : PENDING_SOURCE;
  // 扩展给这段对话定的范围（例如挂着专家）：固定了回答方式就按它、不让换；取不到（接口出错）按没有范围，发消息时服务端照样按
  // 范围来。不管在哪执行，范围都在业务服务那边（本机会话每一轮也是业务服务按它准备的）
  const scope = useQuery({
    queryKey: ['conversations', conversationId, 'scope'],
    queryFn: () => getConversationScope(conversationId),
    staleTime: Infinity,
  }).data;
  return (
    <ConversationView
      conversationId={conversationId}
      source={source}
      chooseModel
      firstMessage={firstMessage}
      initialDraft={carried.draft}
      openOnArrival={carried.open}
      pluginOnArrival={plugin}
      answerMode={scope?.answerMode ?? undefined}
      {...(scope ? scopeParts(conversationId, scope) : {})}
      {...(presetLabel ? { preset: presetLabel } : {})}
    />
  );
}

export default function ChatPage() {
  const { conversationId } = useParams();
  return conversationId ? <ExistingChat key={conversationId} conversationId={conversationId} /> : <NewChat />;
}
