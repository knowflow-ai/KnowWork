/**
 * 底部输入框，照 ChatGPT：大圆角白框，上面是待发的附件和 @ 的小标签，中间是会随内容长高的输入区，
 * 底部一行左边是附件与 @，右边是对话模型下拉（ModelSelect，聊天页才有）、停止与发送（深色圆形按钮）。附件可以点回形针选，
 * 也可以拖进来，图片还可以直接粘贴。
 * 运行中照官方：回车 = 排队发送（followup，排在下一轮，输入框上方的排队栏里看得到），Ctrl/⌘ + 回车 = 插话发送（steer，
 * 交给正在跑的这一轮）；有排队消息时输入框空着按 Ctrl/⌘ + 回车，把排着的全部插话发送；显示停止按钮。
 * 打 @（或点 @ 按钮）弹出点名菜单（mentions/），选中的变成小标签；发出去以后小标签留着，这个对话后面每一问都带上，
 * 直到手动去掉。开头打 / 弹出技能与命令（mentions/slash.ts）：技能同样变成小标签；带参数的命令也变成带 × 的小标签
 * （同 ChatGPT 输入框里选中的工具），输入框里打参数，不带参数的选中就执行，回车执行都不发给模型（mentions/useCommandClaim）；
 * / 开头却不是认得的命令或技能的，不当提问发出去。
 * 底部一行在「+」和 @ 后面是回答方式（智能体 / 快速问答，见 AnswerModeSelect；2026-12-12 设计稿从框外左上角挪进来，
 * 照 ChatGPT 输入框里的工具位，原来浮在框外像一块游离的标签）。框外左上角只剩扩展的提示（问数范围、额度）。
 * 左下角的「+」只管添加文件，插件在 @ 里（界面规范第 11 条）。快速问答只查知识库（检索与阅读），
 * 不能加文件、@ 菜单不列技能，@ 过的技能先不显示也不发，切回智能体还在。
 * 附件一加进来就传上去、开始解析（useDraftAttachments），打字的工夫多半就好了；点发送时还没好的先等着（卡片上显示
 * 上传中、解析中），好了自动发出去，这一轮模型就拿得到解析出的全文。等不及解析可以点「直接发送」。
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { ArrowUp, AtSign, Play, PlusComposer, StopSm } from '@openai/apps-sdk-ui/components/Icon';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import { clipboardFiles } from '@deepseek-ai/dsh-client-ui-conversation/src/client/input/file-intake.ts';
import { QuotePreview } from '@deepseek-ai/dsh-client-ui-primitives/src/client/QuotePreview.tsx';
import { withQuotes } from '../quotes';
import { usePromptRecall } from '../hooks/usePromptRecall';
import { validateMessage, type AnswerMode, type SendMode } from '../../../api/conversations';
import { useComposerInbox } from '../editRequest';
import { useQuery } from '@tanstack/react-query';
import { listMyPlugins } from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { myBuiltinKey } from '../../admin/plugins/queries';
import type { AttachmentChip, SentAttachment } from '../../../api/attachments';
import { mentionKey, type Mention, type MentionSkill } from '../../../api/mentions';
import { skillTitle } from '../../../api/skills';
import { effectiveAnswerMode, useAnswerMode } from '../../../stores/answerMode';
import { slotItems } from '../../../slots/registry';
import { cx } from '../../../ui/cx';
import { toast } from '../../../ui/toastStore';
import { useEmbedMode } from '../../embed/embedMode';
import { sendable, useDraftAttachments, type DraftAttachment } from '../hooks/useDraftAttachments';
import { activeTrigger, withoutTrigger } from '../mentions/candidates';
import { parseSlashLine, resolveCommand, slashTrigger } from '../mentions/slash';
import { SlashMenu } from '../mentions/SlashMenu';
import { SLASH_MENU_ID, slashOptionId, useSlashMenu, type SlashCommands } from '../mentions/useSlashMenu';
import { claimedLine, takesInput, useCommandClaim } from '../mentions/useCommandClaim';
import { MentionChips } from '../mentions/MentionChips';
import { MentionMenu } from '../mentions/MentionMenu';
import { BaseMentionPicker } from '../mentions/BaseMentionPicker';
import type { FileReference } from '../sources';
import { suggestMode } from '../mentions/suggest';
import {
  activeOption,
  MENTION_MENU_ID,
  MentionScopeContext,
  useMentionMenu,
  useMentionOptions,
  type MentionScope,
} from '../mentions/useMentionMenu';
import { AnswerModeSelect, type PresetChoice } from './AnswerModeSelect';
import type { ConversationPlugin } from '../../../api/pluginPages';
import { ModelSelect } from './ModelSelect';
import { AttachmentChips } from './AttachmentChips';
import { isEditableFormat } from '../../preview/previewKind';
import { modeForKey } from './keys';
import { zh as officialZh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts';
import { translator } from '../../../official/locale';

// 回答中的发送按钮、插话键与排队提示用官方会话包的中文词典（同排队栏 composer-stack/QueueBar），不照抄字面量
const official = translator(officialZh);

interface Props {
  readonly running: boolean;
  /** 排在下一轮的消息有几条（排队栏）：有的时候占位文字照官方提示「插话发送全部排队消息」 */
  readonly queued?: number;
  /** 输入框空着按 Ctrl/⌘ + 回车：把排着的全部插话发送（不给就不支持） */
  readonly onSteerQueue?: () => void;
  /** 停止以后还有排着的消息、输入框空着：发送按钮照官方变成「继续发送队列」，从第一条接着发（不给就不支持） */
  readonly onResumeQueue?: () => Promise<void>;
  readonly onSend: (
    text: string,
    mode: SendMode,
    attachments: readonly SentAttachment[],
    mentions: readonly Mention[],
  ) => Promise<void>;
  readonly onStop?: () => Promise<void>;
  /** 进入会话页时接着用新对话页上选的 @ */
  readonly initialMentions?: readonly Mention[];
  readonly disabled?: boolean;
  readonly placeholder?: string;
  /** 输入框下面那行小字；不给就是 DEFAULT_FOOTNOTE */
  readonly footnote?: ReactNode;
  /** 固定的回答方式（嵌在别的页面里的会话，例如扩展的建模面板）：给了就不显示回答方式下拉，按它判断能不能带附件 */
  readonly answerMode?: AnswerMode;
  /** 已有会话的 id（新对话没有）：给左上角那一行里扩展的组件用 */
  readonly conversationId?: string;
  /** 加了附件（快要发消息了），给加的文件名：已有会话借此预热，发送时不用现开宿主上的对话、现建沙箱容器；能在线编辑的文件
   *  还提前起编辑器（ConversationFiles.prewarm） */
  readonly onAttach?: (names: readonly string[]) => void;
  /** @ 候选按谁的范围取（见 MentionScope）：挂了范围的对话给对话 id，还没建对话的专家新对话页给收窄；不给按本人能用的全部 */
  readonly mentionScope?: MentionScope;
  /** 在发送按钮左边显示对话模型下拉（ModelSelect）：聊天页给，嵌在别的页面里的会话不给（沿用默认模型） */
  readonly chooseModel?: boolean;
  /** 这里用不了的输入能力（在哪执行决定的，见 sources.ts）：按钮照常摆着、置灰，悬停写原因 */
  readonly limits?: InputLimits;
  /** 回答方式下拉里的会话预设（例如创造模式）：新对话页能选，已有的预设对话固定显示（见 AnswerModeSelect） */
  readonly preset?: PresetChoice;
  /** @ 里列的上传的插件 */
  readonly plugins?: PluginMenu;
  /** 输入框正下方、那行小字之上的一排（例如新对话页的「在哪执行」） */
  readonly below?: ReactNode;
  /** @ 点名工作文件夹里的文件（见 sources.ts 的 ConversationFiles.references）：给了 @ 菜单多一组「工作文件夹」 */
  readonly fileReferences?: (query: string) => Promise<readonly FileReference[]>;
  /** 拖进来的文件写成 @路径插进光标处（见 sources.ts 的 dropFiles）；给了就不当附件 */
  readonly dropFiles?: (files: readonly File[]) => Promise<MentionBatch>;
  /** 「+」弹系统选择框、选中的写成 @路径插进光标处（见 sources.ts 的 pickFiles）；给了「+」就不是加附件 */
  readonly pickFiles?: () => Promise<MentionBatch>;
  /** 这段对话的 / 命令（见 sources.ts 的 ConversationActions.commands）：给了 / 菜单里多一组命令，回车执行；新对话页不给 */
  readonly commands?: SlashCommands & { readonly run: (line: string) => Promise<void> };
  /**
   * 输入框里还没发出去、能编辑的附件点了直接进编辑器（不用先发一句话）：给了就点得开（传完了才点得开）。
   * 第二个参数是输入框此刻的草稿，新对话页要带着它进会话页
   */
  readonly onOpenDraft?: (attachmentId: string, draft: ComposerDraft) => void;
  /** 接着用的草稿（新对话页点了输入框里的附件、建好对话进会话页时带过来）：打的字与附件；@ 照旧经 initialMentions */
  readonly initialDraft?: ComposerDraft;
  /** 这段对话里发过的话（按先后）：输入框空着按 ↑ 找回 */
  readonly prompts?: readonly string[];
  /** 新对话页备着的空白对话（还没有 conversationId）：别处交来的话（文件面板的「添加到对话」）按它认领 */
  readonly draftConversation?: string;
}

/** 输入框此刻的草稿：打的字、附件、@ */
export interface ComposerDraft {
  readonly text: string;
  readonly attachments: readonly DraftAttachment[];
  readonly mentions: readonly Mention[];
}

/**
 * 输入框 @ 里列的插件（「+」只管添加文件，界面规范第 11 条）：@ 了这一问优先用它的工具。对话页给这段对话的
 * （plugins/conversationPlugins.ts），有右侧标签的同时在右边打开；新对话页给自己能用的（plugins/newChatMenu.ts），还没有对话，不打开
 */
export interface PluginMenu {
  readonly plugins: readonly ConversationPlugin[];
  readonly paneOpener?: (id: string) => (() => void) | undefined;
}

/**
 * 输入框里这里用不了的东西（例如在用户电脑上执行的对话没有服务端的附件、@、回答方式、对话模型）。
 * 不藏起来：切换执行位置时按钮位置不跳，用户也看得出这里能做什么、不能做什么——和快速问答不能带附件同一种做法。
 */
export interface InputLimits {
  /** 回答方式固定为这个：下拉照常显示、不可改 */
  readonly answerMode?: { readonly value: AnswerMode; readonly reason: string };
  /** 附件：tip 是「+」悬停的说明，blocked 是已经加了附件时发送前的提示 */
  readonly attachments?: { readonly tip: string; readonly blocked: string };
  /** @ 整个用不了：@ 按钮置灰，悬停说明原因 */
  readonly mentions?: string;
  readonly model?: string;
}

const NO_SCOPE: MentionScope = {};
const NO_SKILLS: readonly MentionSkill[] = [];
const NO_PROMPTS: readonly string[] = [];
const noBlock = () => undefined;
export const DEFAULT_FOOTNOTE = '回答可能有误，重要结论请点开出处核对';
const NO_FILES_IN_QUICK = '快速问答不能带附件，去掉附件或切换到智能体再发';
/** 「+」选这台电脑上的文件（来源给了 pickFiles）时的悬停说明 */
const PICK_TIP = '选这台电脑上的文件，写成 @路径交给智能体（不上传）';
const UNPARSED = '有文件没能解析，已按原文件交给模型';
const SETTLE_POLL_MS = 200;

// 服务端按扩展名和文件内容一起校验，剪贴板里的截图可能没有文件名或扩展名。
function nameClipboardImage(file: File): File {
  if (file.name.includes('.')) return file;
  const extension = file.type === 'image/png' ? 'png' : file.type === 'image/jpeg' ? 'jpg' : null;
  if (!extension) return file;
  return new File([file], `${file.name || '截图'}.${extension}`, { type: file.type });
}

const NOTES: Partial<Record<DraftAttachment['state'], Pick<AttachmentChip, 'note' | 'busy'>>> = {
  uploading: { note: '上传中', busy: true },
  parsing: { note: '解析中', busy: true },
  failed: { note: '没能解析' },
};

/** 长文档解析完还在生成导读：写到第几段 */
const digestNote = (progress?: readonly [number, number]) =>
  progress ? `生成导读 ${progress[0]}/${progress[1]}` : '生成导读中';

const chipOf = (item: DraftAttachment): AttachmentChip => ({
  name: item.name,
  size: item.size,
  ...(item.state === 'digesting' ? { note: digestNote(item.progress), busy: true } : NOTES[item.state]),
});

const waitsOn = (item: DraftAttachment) => item.state === 'parsing' || item.state === 'digesting';

const WAITING_TEXT = {
  parsing: '解析完自动发送',
  digesting: '导读生成完自动发送',
  uploading: '上传完自动发送',
} as const;

/** 点了发送以后在等什么：解析、导读（点了「直接发送」就不等这两样）、上传。 */
function waitingOn(items: readonly DraftAttachment[], skipped: boolean): keyof typeof WAITING_TEXT | null {
  if (!skipped && items.some((item) => item.state === 'parsing')) return 'parsing';
  if (!skipped && items.some((item) => item.state === 'digesting')) return 'digesting';
  if (items.some((item) => item.state === 'uploading')) return 'uploading';
  return null;
}

/**
 * 等附件传完、解析完、长文档的导读做完（点了「直接发送」就不等解析和导读，传还是要等完，不然没有 id）；
 * 返回那一刻的列表。
 */
async function settle(
  latest: () => readonly DraftAttachment[],
  skip: AbortSignal,
): Promise<readonly DraftAttachment[]> {
  for (;;) {
    const items = latest();
    const busy = items.some((item) => item.state === 'uploading' || (waitsOn(item) && !skip.aborted));
    if (!busy) return items;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

/** 输入区最多长到 8 行（行高 24），再多就在框内滚动。 */
const MAX_HEIGHT = 24 * 8;

/** 输入区随内容长高：先清掉高度量出内容高，再设回去。 */
function useAutoHeight(value: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, MAX_HEIGHT)}px`;
  }, [value]);
  return ref;
}

/** 拖进来、选中的一批文件写成的 @路径；skipped 是写不成的 */
type MentionBatch = { readonly mentions: readonly string[]; readonly skipped: readonly string[] };

export function Composer({
  running,
  queued,
  onSteerQueue,
  onResumeQueue,
  onSend,
  onStop,
  initialMentions = [],
  disabled,
  placeholder,
  footnote = DEFAULT_FOOTNOTE,
  answerMode,
  conversationId,
  onAttach,
  mentionScope = NO_SCOPE,
  chooseModel = false,
  limits,
  preset,
  plugins,
  below,
  fileReferences,
  dropFiles,
  pickFiles,
  commands,
  onOpenDraft,
  initialDraft,
  draftConversation,
  prompts = NO_PROMPTS,
}: Props) {
  const canMention = limits?.mentions === undefined;
  const [value, setValue] = useState(initialDraft?.text ?? '');
  // 认领的 / 命令：行首的小标签，后面打的是参数（mentions/useCommandClaim）
  const commandClaim = useCommandClaim();
  const [caret, setCaret] = useState(0);
  const [mentions, setMentions] = useState<readonly Mention[]>(initialMentions);
  // 引用的回答（QuoteSelection 交来的）：发送时拼成消息开头的引用块
  const [quotes, setQuotes] = useState<readonly string[]>([]);
  // Esc 关掉菜单后，同一个 @ 不再弹出，直到打下一个
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  // 扩展让输入框暂时发不出去的原因（插槽 chat.composer.top 的 block），按登记顺序各占一格；取第一个说
  const tops = slotItems('chat.composer.top');
  const [blocks, setBlocks] = useState<Readonly<Record<number, string>>>({});
  const blockers = useMemo(
    () =>
      tops.map(
        (_, index) => (reason: string | null) =>
          setBlocks((current) => {
            if ((current[index] ?? null) === reason) return current;
            const rest = Object.fromEntries(Object.entries(current).filter(([key]) => key !== String(index)));
            return reason === null ? rest : { ...rest, [index]: reason };
          }),
      ),
    [tops],
  );
  const blocked = Object.values(blocks)[0] ?? null;
  // 点了发送、正等附件传完解析完时，点「直接发送」就不等解析了
  const skipWaiting = useRef<AbortController | null>(null);
  const [skipped, setSkipped] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [dragging, setDragging] = useState(false);
  const draft = useDraftAttachments(initialDraft?.attachments);
  // 能编辑的附件传完就点得开、直接进编辑器；还有在传的先不给点（新对话页要带着附件跳进会话页，传到一半的会丢）
  const uploading = draft.items.some((item) => item.state === 'uploading');
  const openDraft =
    onOpenDraft && !sending && !uploading
      ? (_chip: AttachmentChip, index: number) => {
          const item = draft.items[index];
          const id = item?.id;
          return id && isEditableFormat(item.name)
            ? () => onOpenDraft(id, { text: value, attachments: draft.items, mentions })
            : undefined;
        }
      : undefined;
  const chosen = useAnswerMode((s) => s.mode);
  const modes = useAnswerMode((s) => s.options);
  const setMode = useAnswerMode((s) => s.setMode);
  const scope = mentionScope;
  const { options: offered } = useMentionOptions(scope);
  // 选了会话预设（例如创造模式）按智能体答：已有的预设对话不看全局选的回答方式
  const presetMode = preset?.value !== undefined ? 'agent' : undefined;
  const quick = (answerMode ?? limits?.answerMode?.value ?? presetMode ?? chosen) === 'quick';
  // 附件这里用不了：快速问答没有读文件的工具；别处执行的对话由来源说明原因
  const noFiles =
    limits?.attachments ?? (quick ? { tip: '快速问答不能带附件', blocked: NO_FILES_IN_QUICK } : null);
  // 这一问算数的 @：快速问答用不了技能
  const scoped = !canMention ? [] : quick ? mentions.filter((m) => m.type !== 'skill') : mentions;
  // @ 了在别的回答方式里效果更好的东西（例如数据源）：提示切过去；固定了回答方式的不提示
  const suggestion =
    answerMode || limits?.answerMode || presetMode
      ? null
      : suggestMode(scoped, offered.extensions, effectiveAnswerMode(chosen, modes), modes);
  const picker = useRef<HTMLInputElement>(null);
  const input = useAutoHeight(value);
  const found = canMention ? activeTrigger(value, caret) : null;
  const trigger = found && found.start !== dismissed ? found : null;
  // 开头的 /：技能（快速问答、@ 用不了时不列）与这段对话的命令。Esc 关掉后，打的字变了再弹
  const slashSkills = canMention && !quick ? offered.skills : NO_SKILLS;
  const slashing = commands !== undefined || slashSkills.length > 0 ? slashTrigger(value, caret) : null;
  const [slashClosed, setSlashClosed] = useState<string | null>(null);
  const slash = slashing && slashClosed !== value.slice(0, caret) ? slashing : null;
  // 管理员上架了、自己没装的预置插件：/ 菜单底下提示去哪儿装（嵌入页的访客没有个人设置，不提示）
  const { inspect: ownAccount, plugins: pluginsAllowed } = useEmbedMode();
  const myPlugins = useQuery({
    queryKey: myBuiltinKey(currentWorkspaceId()),
    queryFn: listMyPlugins,
    enabled: slash !== null && ownAccount,
    staleTime: 30_000,
  });
  const unopened = (myPlugins.data ?? []).filter((p) => !p.enabled).map((p) => p.name);
  const placeCaret = (position: number) => {
    setCaret(position);
    requestAnimationFrame(() => {
      // 快速进入点名分组后，上一帧安排的光标复位不能抢走搜索框焦点。
      if (document.activeElement?.closest('[data-mention-picker]')) return;
      input.current?.focus();
      input.current?.setSelectionRange(position, position);
    });
  };
  // 能 @ 的插件：预置的（@ 候选接口给）加上传的；嵌入页的访客不列
  const uploaded = plugins?.plugins;
  const mentionable = useMemo(
    () => [...(pluginsAllowed ? offered.plugins : []), ...(uploaded ?? [])],
    [pluginsAllowed, offered.plugins, uploaded],
  );
  const menu = useMentionMenu(
    trigger,
    (mention) => {
      if (!trigger) return;
      const picked = mentions.some((m) => mentionKey(m) === mentionKey(mention))
        ? mentions
        : [...mentions, mention];
      const text = withoutTrigger(value, trigger, caret);
      setMentions(picked);
      setValue(text);
      placeCaret(trigger.start);
      if (mention.type === 'plugin') plugins?.paneOpener?.(mention.id)?.();
    },
    () => setDismissed(found?.start ?? null),
    !quick,
    scope,
    fileReferences && {
      list: fileReferences,
      // 照官方 @file：选中的 @路径作为文字留在消息里（模型自己去读）；文件补一个空格结束，文件夹不结束、接着往下列
      insert: (file) => {
        if (!trigger) return;
        const text = file.kind === 'directory' ? file.insert : `${file.insert} `;
        setValue(value.slice(0, trigger.start) + text + value.slice(caret));
        placeCaret(trigger.start + text.length);
      },
    },
    mentionable,
  );
  /** 一行 / 命令：交给执行的一方，不发给模型；结果由对话里的命令气泡显示。keep 是执行时输入框里留下的字，
   * restore 是失败时怎么放回去（不给就把这一行写回输入框） */
  const runLine = async (line: string, keep = '', restore?: () => void) => {
    if (!commands) return;
    setSending(true);
    setValue(keep);
    setCaret(0);
    try {
      await commands.run(line);
    } catch (error) {
      if (restore) restore();
      else setValue((current) => current || line);
      toast.error(error instanceof Error ? error.message : '命令没能执行，请稍后重试');
    } finally {
      setSending(false);
    }
  };

  const slashMenu = useSlashMenu(
    slash,
    slashSkills,
    commands,
    (row) => {
      const rest = value.slice(caret).replace(/^\s+/, '');
      if (row.kind === 'skill') {
        const mention: Mention = { type: 'skill', id: row.skill.name, name: skillTitle(row.skill) };
        setMentions((current) =>
          current.some((m) => mentionKey(m) === mentionKey(mention)) ? current : [...current, mention],
        );
        setValue(rest);
        placeCaret(0);
        return;
      }
      // 带参数的命令变成带 × 的小标签（同 ChatGPT 输入框里选中的工具），输入框里打参数；不带参数的选中就执行
      if (!takesInput(row.command)) {
        void runLine(`/${row.command.name}`, rest);
        return;
      }
      commandClaim.take({ command: row.command });
      setValue(rest);
      placeCaret(0);
    },
    () => setSlashClosed(value.slice(0, caret)),
  );
  const openMention = () => {
    // 点 @ 按钮：在光标处补一个 @（前面不是空白就先空一格），菜单随之弹出
    const at = input.current?.selectionStart ?? value.length;
    const gap = at > 0 && !/\s/.test(value[at - 1] ?? '') ? ' ' : '';
    setValue(`${value.slice(0, at)}${gap}@${value.slice(at)}`);
    setDismissed(null);
    placeCaret(at + gap.length + 1);
  };

  const addFiles = (incoming: readonly File[]) => {
    if (disabled) return;
    if (noFiles) {
      toast.warning(noFiles.blocked);
      return;
    }
    const problem = draft.add(incoming);
    if (problem) toast.warning(problem);
    if (incoming.length > 0) onAttach?.(incoming.map((file) => file.name));
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    if (disabled || !data) return;
    const files = data.items?.length ? clipboardFiles(data).files : [];
    const images = (files.length ? files : Array.from(data.files ?? [])).filter((file) =>
      file.type.startsWith('image/'),
    );
    if (!images.length) return;
    // 图文一起复制时，让输入框按原来的选区和光标位置粘贴文字。
    if (!data.types?.includes('text/plain')) event.preventDefault();
    addFiles(images.map(nameClipboardImage));
  };
  // 插在光标处：前面不是空白就先空一格，后面跟一个空格。按输入框此刻的内容插（等桌面端回话的工夫用户可能又打了字）
  const insertAtCaret = (words: string) => {
    const current = input.current?.value ?? value;
    const at = input.current?.selectionStart ?? current.length;
    const gap = at > 0 && !/\s/.test(current[at - 1] ?? '') ? ' ' : '';
    const text = `${gap}${words} `;
    setValue(`${current.slice(0, at)}${text}${current.slice(at)}`);
    placeCaret(at + text.length);
  };
  // 拖进来、「+」选中的文件写成 @路径插在光标处（每个之间空一格），模型自己去读
  const insertMentions = async (load: () => Promise<MentionBatch>, fallback: string) => {
    try {
      const { mentions: written, skipped } = await load();
      if (skipped.length > 0)
        toast.warning(`有 ${skipped.length} 个没能写成路径（文件不在了，或路径里有引号）`);
      if (written.length > 0) insertAtCaret(written.join(' '));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : fallback);
    }
  };
  // 「+」：来源给了 pickFiles（本机对话）就是选这台电脑上的文件写成 @路径，否则是加附件
  const choosesFromDisk = pickFiles !== undefined;
  const chooseFiles = () => {
    if (pickFiles) void insertMentions(pickFiles, '没能打开选择文件的窗口');
    else picker.current?.click();
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (disabled) return;
    const files = Array.from(event.dataTransfer.files);
    if (dropFiles) {
      if (files.length > 0) void insertMentions(() => dropFiles(files), '没能读出拖进来的文件');
      return;
    }
    addFiles(files);
  };

  /** / 开头的一行：认得的命令就执行、认得的技能就变成小标签（后面的字照常发）；都不是就提示，不当提问发出去（同官方）。
   * 返回 true 表示已经处理了，不再当普通消息发 */
  const slashLine = async (mode: SendMode, text: string): Promise<boolean> => {
    const line = parseSlashLine(text);
    if (!line) return false;
    let listed = slashMenu.commands;
    if (commands && !listed) {
      try {
        listed = await commands.list();
      } catch {
        listed = undefined;
      }
    }
    const command = listed ? resolveCommand(line.name, listed) : undefined;
    if (command) {
      // 打的是中文写法（/目标）时换成登记的名字再发
      await runLine(`/${command.name}${line.rest}`.trim());
      return true;
    }
    const skill = slashSkills.find((s) => s.name === line.name);
    if (skill) {
      const mention: Mention = { type: 'skill', id: skill.name, name: skillTitle(skill) };
      setMentions((current) =>
        current.some((m) => mentionKey(m) === mentionKey(mention)) ? current : [...current, mention],
      );
      const rest = line.rest.trim();
      setValue(rest);
      if (rest)
        void submit(mode, rest, [...scoped.filter((m) => mentionKey(m) !== mentionKey(mention)), mention]);
      return true;
    }
    toast.warning(
      commands
        ? `没有 /${line.name} 这个命令或技能；要发普通消息，开头别用 /`
        : `命令在对话开始以后才能用；要发普通消息，开头别用 /`,
    );
    return true;
  };

  /** 发出去：text 不给就发输入框里的（别处交来的一句话直接发时给 text）；withMentions 不给就用小标签里的 */
  const submit = async (mode: SendMode, text: string = value, withMentions?: readonly Mention[]) => {
    if (blocked) {
      toast.warning(blocked);
      return;
    }
    const claim = commandClaim.claim;
    if (claim && withMentions === undefined) {
      // 认领的命令连同参数执行；失败时标签和参数都放回去
      commandClaim.release();
      await runLine(claimedLine(claim, text), '', () => {
        commandClaim.take(claim);
        setValue(text);
      });
      return;
    }
    if (withMentions === undefined && (await slashLine(mode, text))) return;
    const message = withQuotes(quotes, text);
    const problem = validateMessage(text) ?? validateMessage(message);
    if (problem) {
      toast.warning(problem);
      return;
    }
    if (noFiles && draft.items.length > 0) {
      toast.warning(noFiles.blocked);
      return;
    }
    setSending(true);
    const skip = new AbortController();
    skipWaiting.current = skip;
    try {
      const ready = await settle(draft.latest, skip.signal);
      // 发出去这一刻就清空（消息已经摆进对话、显示「思考中」），不等发送接口返回：接口要认领附件、可能还要重开宿主上的
      // 对话、现建沙箱容器，冷的时候两三秒，输入框一直留着像没发出去。发送失败再把文字和附件放回来
      const items = draft.latest();
      setValue('');
      setCaret(0);
      draft.clear();
      setQuotes([]);
      try {
        await onSend(message, mode, sendable(ready), withMentions ?? scoped);
      } catch (error) {
        setValue((current) => current || text);
        draft.restore(items);
        setQuotes((current) => [...quotes, ...current]);
        throw error;
      }
      if (ready.some((item) => item.state === 'failed')) toast.warning(UNPARSED);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '消息没有发出去，请稍后重试');
    } finally {
      setSending(false);
      setSkipped(false);
      skipWaiting.current = null;
    }
  };
  // 别处交来的一句话（编辑器里的「AI 修改」、文件面板的「添加到对话」，editRequest.ts）：插在光标处的照插；
  // 输入框空着、要直接发就发；否则接在已有内容后面，等用户发
  const request = useComposerInbox((state) => state.request);
  const take = useComposerInbox((state) => state.take);
  const inbox = conversationId ?? draftConversation;
  useEffect(() => {
    if (request === null || inbox === undefined || request.conversationId !== inbox) return;
    take(request.id);
    if (request.quote) {
      // 引用是外面交来的一件事，来一次加一条，不是由别的状态算出来的
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setQuotes((current) => [...current, request.text]);
      input.current?.focus();
      return;
    }
    if (request.caret) {
      insertAtCaret(request.text);
      return;
    }
    const current = input.current?.value ?? value;
    if (request.send && !current.trim() && quotes.length === 0 && !sending && !disabled) {
      void submit('followup', request.text);
      return;
    }
    const next = current.trim() ? `${current.trimEnd()}\n\n${request.text}` : request.text;
    setValue(next);
    placeCaret(next.length);
    // 只在来了新的一句时处理；submit、value 每次渲染都变，不跟着它们重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, inbox]);
  const skipParsing = () => {
    skipWaiting.current?.abort();
    setSkipped(true);
  };
  // 点了发送、还在等附件：说一句在等什么；等的是解析、导读就给「直接发送」
  const waitingFor = !sending ? null : waitingOn(draft.items, skipped);

  const stop = async () => {
    if (!onStop) return;
    setStopping(true);
    try {
      await onStop();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '没能停止，请稍后重试');
    } finally {
      setStopping(false);
    }
  };

  // 停止以后排着的消息留着（官方 InputBar 的 primaryResumesQueue）：输入框里什么都没有时，发送按钮就是接着发
  const resumes =
    onResumeQueue !== undefined &&
    !running &&
    (queued ?? 0) > 0 &&
    !value.trim() &&
    !commandClaim.claim &&
    quotes.length === 0 &&
    draft.items.length === 0;
  const resume = async () => {
    if (!onResumeQueue) return;
    setResuming(true);
    try {
      await onResumeQueue();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : official('queue.resumeFailed'));
    } finally {
      setResuming(false);
    }
  };
  const sendLabel = running ? official('input.send.queue') : resumes ? official('queue.resume') : '发送';

  const recall = usePromptRecall(prompts, {
    value,
    put: (text) => {
      setValue(text);
      placeCaret(text.length);
    },
  });
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashMenu.onKey(event) || menu.onKey(event)) {
      event.preventDefault();
      return;
    }
    if (commandClaim.onKey(event, slashMenu.commands, setValue, placeCaret)) return;
    if (!commandClaim.claim && recall(event)) {
      event.preventDefault();
      return;
    }
    const mode = modeForKey({ ...event, isComposing: event.nativeEvent.isComposing }, running);
    if (!mode) return;
    event.preventDefault();
    // 照官方：空着按插话键，把排队栏里的全部插话发送
    if (mode === 'steer' && !value.trim() && !commandClaim.claim && (queued ?? 0) > 0 && onSteerQueue) {
      onSteerQueue();
      return;
    }
    if (!sending) void submit(mode);
  };

  return (
    <MentionScopeContext.Provider value={scope}>
      <div className="kw-composer">
        {/* 扩展的提示（问数范围、额度）；都不显示时这一行是空的，样式里藏掉（:empty）。回答方式由外面定死的输入框
            （例如网页嵌入）不放，同原来 */}
        {answerMode ? null : (
          <div className="kw-composer-top">
            {tops.map(({ Component }, index) => (
              <Component
                key={index}
                conversationId={conversationId}
                answerMode={limits?.answerMode?.value ?? presetMode ?? effectiveAnswerMode(chosen, modes)}
                running={running}
                block={blockers[index] ?? noBlock}
              />
            ))}
          </div>
        )}
        {suggestion ? (
          <div className="kw-composer-suggest" role="status">
            <span>
              @ 了{suggestion.kind}，切换到「{suggestion.mode.label}」回答会更准
            </span>
            <Button
              color="secondary"
              variant="ghost"
              size="xs"
              disabled={disabled}
              onClick={() => setMode(suggestion.mode.id)}
            >
              切换
            </Button>
          </div>
        ) : null}
        {/* @ 菜单贴着输入框弹出，不算上面那一行 */}
        <div className="kw-composer-main">
          {menu.open && menu.group === 'bases' && trigger ? (
            <BaseMentionPicker
              key={trigger.start}
              bases={menu.options.bases}
              query={trigger.query}
              current={mentions}
              onApply={(next) => {
                setMentions(next);
                setValue(withoutTrigger(value, trigger, caret));
                menu.leave();
                placeCaret(trigger.start);
              }}
              onBack={() => {
                menu.leave();
                placeCaret(caret);
              }}
              onCancel={() => {
                menu.leave();
                setValue(withoutTrigger(value, trigger, caret));
                placeCaret(trigger.start);
              }}
              onDismiss={() => {
                menu.leave();
                setDismissed(trigger.start);
              }}
            />
          ) : (
            <MentionMenu menu={menu} onReturn={() => placeCaret(caret)} />
          )}
          <SlashMenu menu={slashMenu} unopened={ownAccount ? unopened : []} />
          <div
            className={cx('kw-composer-box', dragging && 'is-dragging', disabled && 'is-disabled')}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            onClick={(event) => {
              // 点框里的空白处也能开始输入，和 ChatGPT 一样
              if (event.target === event.currentTarget) input.current?.focus();
            }}
          >
            {draft.items.length > 0 ? (
              // 点了发送以后不能移除：要发出去的就是这几个
              <AttachmentChips
                items={draft.items.map(chipOf)}
                onRemove={sending ? undefined : (index) => draft.remove(draft.items[index]?.key ?? '')}
                openerOf={openDraft}
                label="待发送的附件"
              />
            ) : null}
            {waitingFor ? (
              <div className="kw-composer-waiting">
                <span>{WAITING_TEXT[waitingFor]}</span>
                {waitingFor !== 'uploading' ? (
                  <Button color="secondary" variant="ghost" size="2xs" onClick={skipParsing}>
                    不等了，直接发送
                  </Button>
                ) : null}
              </div>
            ) : null}
            {quotes.length > 0 ? (
              <div className="kw-composer-quotes" aria-label="引用的回答" role="group">
                {quotes.map((text, index) => (
                  <QuotePreview
                    key={index}
                    text={text}
                    removal={{
                      label: '去掉这条引用',
                      onRemove: () => setQuotes((current) => current.filter((_, i) => i !== index)),
                    }}
                  />
                ))}
              </div>
            ) : null}
            <MentionChips
              items={canMention ? scoped : []}
              label="这一问 @ 点名的内容"
              leading={commandClaim.chip}
              onRemove={(mention) =>
                setMentions((current) => current.filter((m) => mentionKey(m) !== mentionKey(mention)))
              }
            />
            <textarea
              ref={input}
              className="kw-composer-input"
              rows={1}
              value={value}
              disabled={disabled}
              placeholder={
                placeholder ??
                (commandClaim.claim
                  ? (commandClaim.claim.command.hint ?? '')
                  : running
                    ? (queued ?? 0) > 0
                      ? official('placeholder.steerQueue')
                      : '补充要求或下一条消息'
                    : quick
                      ? '在知识库里查…'
                      : '有问题，尽管问')
              }
              aria-label="消息"
              aria-controls={slashMenu.open ? SLASH_MENU_ID : menu.open ? MENTION_MENU_ID : undefined}
              aria-activedescendant={
                slashMenu.open
                  ? slashMenu.rows[slashMenu.active]
                    ? slashOptionId(slashMenu.active)
                    : undefined
                  : activeOption(menu)
              }
              onChange={(event) => {
                setValue(event.target.value);
                setCaret(event.target.selectionStart);
              }}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
              onBlur={(event) => {
                if (!(
                  event.relatedTarget instanceof Element &&
                  event.relatedTarget.closest('[data-mention-picker]')
                )) {
                  setDismissed(found?.start ?? null);
                }
              }}
              onFocus={() => setDismissed(null)}
              onPaste={onPaste}
              onKeyDown={onKeyDown}
            />
            <div className="kw-composer-bar">
              <>
                {/* 快速问答没有读文件的工具，附件放进去也没人读；别处执行的对话由来源说明。来源给了 pickFiles（本机对话）时
                      「+」是选这台电脑上的文件，写成 @路径。插件改到 @ 里了（界面规范第 11 条：「+」只管附件） */}
                <Tooltip content={choosesFromDisk ? PICK_TIP : noFiles ? noFiles.tip : '添加文件'} compact>
                  <span>
                    <Button
                      color="secondary"
                      variant="ghost"
                      uniform
                      aria-label="添加文件"
                      disabled={disabled || (noFiles !== null && !choosesFromDisk)}
                      onClick={chooseFiles}
                    >
                      <PlusComposer />
                    </Button>
                  </span>
                </Tooltip>
                <input
                  ref={picker}
                  type="file"
                  multiple
                  hidden
                  aria-label="选择文件"
                  onChange={(event) => {
                    addFiles(Array.from(event.target.files ?? []));
                    event.target.value = '';
                  }}
                />
              </>
              <Tooltip
                content={
                  limits?.mentions ??
                  (quick ? '@ 点名知识库、文件或标签' : '@ 点名知识库、文件或标签；开头打 / 用技能或命令')
                }
                compact
              >
                <span>
                  <Button
                    color="secondary"
                    variant="ghost"
                    uniform
                    aria-label="@ 点名"
                    disabled={disabled || !canMention}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={openMention}
                  >
                    <AtSign />
                  </Button>
                </span>
              </Tooltip>
              {answerMode ? null : limits?.answerMode ? (
                <Tooltip content={limits.answerMode.reason} compact>
                  <span>
                    <AnswerModeSelect locked={limits.answerMode.value} />
                  </span>
                </Tooltip>
              ) : (
                <AnswerModeSelect disabled={disabled} {...(preset ? { preset } : {})} />
              )}
              <span className="kw-composer-spacer" />
              {limits?.model ? (
                <Tooltip content={limits.model} compact>
                  <span>
                    <Button color="secondary" variant="ghost" size="sm" disabled>
                      默认模型
                    </Button>
                  </span>
                </Tooltip>
              ) : chooseModel ? (
                <ModelSelect conversationId={conversationId} disabled={disabled} />
              ) : null}
              {running && onStop ? (
                <Tooltip content="停止" compact>
                  <Button
                    color="secondary"
                    variant="outline"
                    uniform
                    aria-label="停止"
                    loading={stopping}
                    onClick={() => void stop()}
                  >
                    <StopSm />
                  </Button>
                </Tooltip>
              ) : null}
              <Tooltip content={blocked ?? sendLabel} compact>
                <Button
                  color="primary"
                  uniform
                  aria-label={sendLabel}
                  loading={sending || resuming}
                  disabled={
                    (!value.trim() && !commandClaim.claim && !resumes) || disabled || blocked !== null
                  }
                  onClick={() => void (resumes ? resume() : submit('followup'))}
                >
                  {resumes ? <Play /> : <ArrowUp />}
                </Button>
              </Tooltip>
            </div>
          </div>
        </div>
        {below ? <div className="kw-composer-below">{below}</div> : null}
        <div className="kw-composer-hint">
          {running
            ? `回车${official('input.send.queue')} · Ctrl/⌘ + 回车${official('input.send.steer')} · `
            : ''}
          {footnote}
        </div>
      </div>
    </MentionScopeContext.Provider>
  );
}
