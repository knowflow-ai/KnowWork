/**
 * 对话的来源：智能体在哪执行（「云端」是业务服务；扩展可以经插槽 chat.sources 登记别的，例如「本机」），
 * id 就是对话的 source 字段。界面只有一套、数据只有一份（界面规范 1.6）：不管在哪执行，列表、历史、实时显示都从业务服务读，
 * 来源只管三件事——
 * - 新对话页输入框下面「在哪执行」的那一项（名字、说明、图标），选中后旁边的控件（Picker，例如选工作文件夹）；
 * - 新对话怎么建、标题与小字；输入框里哪些东西这里用不了（limits：置灰并说明原因，不藏，切换时按钮位置不跳）；
 * - 会话页：发消息、停止、审批交给谁（actions），这里能不能继续；
 * - 这段对话里的文件怎么读、转、存、打开（files）：云端读业务服务，本机由那台电脑读，前端只有一条路径。
 * 只有一个来源（网页、手机）时，新对话页不显示「在哪执行」。
 */
import type { FileVersion, WorkspaceSearchAnswer, WorkspaceSearchRequest } from '../../api/workspaceFiles';
import type { ComponentType, SVGProps } from 'react';
import {
  DEVICE_SOURCE,
  type AnswerMode,
  type CommandOutcome,
  type ConversationCommand,
  type QuestionAnswer,
  type ScopeClaim,
  type TurnRequest,
  type WorkOutput,
} from '../../api/conversations';
import { Globe } from '@openai/apps-sdk-ui/components/Icon';
import type { InputLimits } from './components/Composer';
import type { SentAttachment } from '../../api/attachments';
import type { Mention } from '../../api/mentions';
import { slotItems } from '../../slots/registry';
import { listNewChatCommands } from '../../api/plugins';
import { SERVER_ACTIONS } from './serverActions';
import { SERVER_FILES } from './serverFiles';
import type { FirstMessage } from './hooks/useConversation';
import { startConversation } from './startConversation';

export interface StartInput {
  readonly text: string;
  readonly attachments: readonly SentAttachment[];
  readonly mentions: readonly Mention[];
  readonly answerMode: AnswerMode;
  /** 要挂的东西（例如从专家页开的对话挂这个专家）：不管在哪执行都在建对话时挂上 */
  readonly scope?: ScopeClaim;
  /** 新对话页上直接执行的一行 / 命令：给了就建好对话后执行它，不发第一句（text 不用） */
  readonly command?: string;
  /** 只建对话、不发第一句，标题用 text（输入框里的附件直接进编辑器时用：先有对话才能放文件） */
  readonly blank?: boolean;
  /** 会话预设（例如造插件的创造模式）：建对话时带上，云端、本机都写进开会话的合同 */
  readonly preset?: string;
  /** 新对话页备着的空白对话（来源的 useDraft 给的编号）：在它上面开始、不另建；对不上（换了文件夹这类）来源照旧新建 */
  readonly draft?: string;
}

/** 消息上已经发出去的附件（工作区里的路径 input/...），或输入框里还没发出去的（暂存时给的 id） */
export type AttachmentSource = { readonly path: string } | { readonly attachmentId: string };

/**
 * 这段对话里的文件（方案 7.7.3：网页与桌面同一套，照 DSH 官方「对话加路径」）：路径原样交出去，相对路径由执行的一方按这段对话的
 * 工作目录解析。回答里的文件链接、交付卡片都经它读，交给同一个预览抽屉。只在这里能继续这段对话时用；没有的话文件链接只显示文字。
 * 动作不给就不显示对应按钮。出错抛 ApiError（说明给人看）。
 */
export interface ConversationFiles {
  /** 整个文件的原件字节 */
  readonly read: (conversationId: string, path: string) => Promise<ArrayBuffer>;
  /** Word、PPT 等转成的 PDF（给 PDF 阅读器）；不给就只有 PDF 原件能用 PDF 阅读器 */
  readonly pdf?: (conversationId: string, path: string) => Promise<ArrayBuffer>;
  /** 来源支持分段预览时提供地址；本机文件继续用原来的字节读取。 */
  readonly pdfRangeUrl?: (conversationId: string, path: string) => string;
  /** 存到本机：桌面端是另存为（弹保存对话框），网页是下载 */
  readonly save?: (conversationId: string, path: string) => Promise<void>;
  /** 用本机程序打开（app）或在文件管理器里显示（reveal）：只有文件就在这台电脑上时有 */
  readonly open?: (conversationId: string, path: string, how: 'app' | 'reveal') => Promise<void>;
  /**
   * 在编辑器里打开：返回编辑器地址，这种文件、这里编辑不了时返回 null；打不开时抛错（说明写在预览上方）。
   * 桌面端的本机对话给；云端对话由扩展经插槽 chat.files.server 给。预览抽屉有它就直接是编辑器
   */
  readonly edit?: (conversationId: string, path: string) => Promise<{ readonly url: string } | null>;
  /**
   * 附件（工作区 input/ 里的，只读）编辑用的副本：工作目录根上的同名文件，已有就用它（上次点开改过的），返回它的路径；
   * 这里编辑不了时返回 null（照旧只读预览原件）。点消息上的附件卡片时，能编辑的格式先要副本再按副本打开；
   * 输入框里还没发出去的附件给 id，先认领进这段对话再建副本，不用先发一句话。给了 edit 的来源才给
   */
  readonly workingCopy?: (conversationId: string, source: AttachmentSource) => Promise<string | null>;
  /**
   * 输入框里还没发出去的附件能不能直接进编辑器（这里开着在线编辑）：能的话输入框里能编辑的附件卡片点得开。
   * 先问一声，因为新对话页点了要先建对话，开不了时不能白建一个。给了 workingCopy 的来源才给
   */
  readonly editsDrafts?: () => Promise<boolean>;
  /**
   * 编辑器说这份文件存了盘（GenOffice 补丁 2 的 `genoffice:saved`：保存、自动保存、智能体存盘都算）：云端要把编辑器里的
   * 文件存回对话，成为这个路径的新一版；本机不用给（文件就在那台电脑的磁盘上）
   */
  readonly saved?: (conversationId: string, path: string) => Promise<void>;
  /**
   * 编辑器里开着的文件，每轮结束时变没变（AI 在这一轮里改了它）、编辑器里有没有没存的改动：path 与 edit 时的写法一样。
   * 返回取消订阅。给了 edit 的来源才给
   */
  readonly editorChanges?: (
    conversationId: string,
    listener: (files: readonly EditedFile[]) => void,
  ) => () => void;
  /** 丢掉编辑器里没存的改动（载入磁盘上被改过的版本之前） */
  readonly discardEdits?: (conversationId: string, path: string) => Promise<void>;
  /**
   * 页面上出现了文件（对话里的附件、交付的文件，输入框里刚加的附件），很可能要点开：提前把编辑器起好，点开时不用等。
   * 给的是文件名或路径，是不是能编辑的格式、多久叫一次由给的一方判断；不等结果、不报错（云端在线编辑：按人起的 Office 容器）
   */
  readonly prewarm?: (names: readonly string[]) => void;
  /**
   * @ 点名工作文件夹里的文件（照官方 @file 补全）：按路径查找词列出文件与文件夹。只有执行的一方看得到文件夹时有
   * （本机对话；云端对话的沙箱目录用户现在看不到，先不给）
   */
  readonly references?: (conversationId: string, query: string) => Promise<readonly FileReference[]>;
  /**
   * 文件面板里的一个文件（path 同 list）写成 @ 引用的文字，同 @ 菜单选中它时插的：文件右键「添加到对话」用
   * （照官方 dsh-client-ui-reference 的 Add to chat）。给了 list 的来源才可能给
   */
  readonly mention?: (conversationId: string, path: string) => Promise<string>;
  /**
   * 文件面板（照 DSH 官方的工作区文件）：工作文件夹里一层的直接子项，path 相对工作文件夹、根是空串。只有执行的一方看得到
   * 文件夹时有（本机对话）
   */
  readonly list?: (conversationId: string, path: string) => Promise<DirectoryListing>;
  /** 在文件管理器里显示工作文件夹里的一个文件夹（path 同 list，根是空串）：文件面板文件夹的右键 */
  readonly revealFolder?: (conversationId: string, path: string) => Promise<void>;
  /** 跟着一层（list 的 path）的变化，变了调 listener；返回停止跟的函数。给了 list 的来源才可能给 */
  readonly watch?: (conversationId: string, path: string, listener: () => void) => () => void;
  /**
   * 文件标签看文件变没变（官方 workspaceFiles/stat 的版本号，不读内容）：变了才重新读，文件不在了在头部上方说一句
   * （同官方文件预览）。path 同 read。给了 watch 的来源才可能给
   */
  readonly stat?: (conversationId: string, path: string) => Promise<FileVersion>;
  /**
   * 文件页的全工作区搜索（照官方 workspaceFiles.search）：按名字（不带 /）或相对路径（带 /）找，不分大小写；
   * 结果是相对工作文件夹的路径。给了 list 的来源才可能给
   */
  readonly search?: (
    conversationId: string,
    request: WorkspaceSearchRequest,
  ) => Promise<WorkspaceSearchAnswer>;
  /**
   * 文件页的树根：这段对话的工作文件夹在执行那台电脑上的位置（官方文件页按它列、标题行显示它）。云端对话是会话容器里的
   * /workspace，本机对话是那台电脑上的文件夹；还不知道时 get 给 undefined（文件页先说没有工作目录），知道了经 subscribe 通知。
   * 给了 list 的来源才给
   */
  readonly folder?: {
    readonly get: (conversationId: string) => string | undefined;
    readonly subscribe: (listener: () => void) => () => void;
  };
}

/** 工作文件夹里的一层（官方 WorkspaceDirectoryListing 加上工作文件夹本身的位置） */
export interface DirectoryListing {
  /** 工作文件夹在执行那台电脑上的位置（标题行显示）；不知道是 null */
  readonly root: string | null;
  /** 这一层相对工作文件夹的路径，根是空串；子项路径是它和名字用 / 拼起来 */
  readonly path: string;
  readonly entries: readonly DirectoryEntry[];
  /** 条目太多，后面的没列出来 */
  readonly truncated: boolean;
  /**
   * false：工作目录现在不在（云端对话的会话容器被空闲回收、还没跑过命令），列的是这段对话交付过的文件（服务端按它们的
   * 路径拼出目录），点开读收好的那份。不给按在（本机对话的文件夹一直在）
   */
  readonly live?: boolean;
}

export interface DirectoryEntry {
  readonly name: string;
  /** 符号链接按它指向的算；other 是既不是文件也不是文件夹的（打不开，照样列出来） */
  readonly type: 'file' | 'directory' | 'other';
  readonly size?: number;
}

/** 一轮结束时编辑器里开着的一个文件：changed 磁盘上变了，unsaved 编辑器里还有没存的改动 */
export interface EditedFile {
  readonly path: string;
  readonly changed: boolean;
  readonly unsaved: boolean;
}

/** 工作文件夹里的一项：insert 是选中后写进消息的文字（照官方语法格式化好的 @路径，带空格的加引号），模型自己去读 */
export interface FileReference {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly insert: string;
}

/** 排队栏的操作（排在下一轮的消息）：编辑原话、删除、插话发送，停止以后接着发，规则照官方（宿主 queue.mjs） */
export interface QueueActions {
  readonly edit: (conversationId: string, itemId: string, text: string) => Promise<void>;
  readonly remove: (conversationId: string, itemId: string) => Promise<void>;
  readonly steer: (conversationId: string, itemId: string) => Promise<void>;
  /** 停止时排着的消息留着不发：从第一条开始接着发 */
  readonly resume: (conversationId: string) => Promise<void>;
}

/** 正在进行的工作（子智能体、后台任务）：核对哪些还在跑、停一件、看后台任务的输出（宿主 work.mjs，官方服务） */
export interface WorkActions {
  /** 此刻还在跑的编号 */
  readonly running: (conversationId: string) => Promise<readonly string[]>;
  readonly stop: (conversationId: string, workId: string) => Promise<void>;
  readonly output: (conversationId: string, workId: string) => Promise<WorkOutput>;
  /** 后台任务在跑、还没有输出时写什么（云端的命令跑完才交回输出） */
  readonly noOutputYet: string;
}

/** 限时提问的倒计时：剩余时长（题号 → 毫秒，只有前台还在等的限时题）、续约认领、报到时 */
export interface QuestionCountdown {
  readonly remaining: (conversationId: string) => Promise<ReadonlyMap<string, number>>;
  readonly hold: (conversationId: string, questionId: string) => Promise<void>;
  readonly timeout: (conversationId: string, questionId: string) => Promise<void>;
}

/**
 * 这段对话的操作交给谁：云端那份交业务服务（serverActions.ts），本机那份由扩展给（交这台电脑上的桌面端）。会话页只认来源给的这一份，
 * 不判断在哪执行。出错抛 ApiError（说明给人看）。
 */
export interface ConversationActions {
  /** 这里能不能继续这段对话：能返回 null，不能返回原因（输入框不可用，占位文字写它） */
  readonly check: (conversationId: string) => Promise<string | null>;
  /**
   * 发一句：turn 和云端发消息是同一个请求，来源原样交给执行的一方，由它交业务服务准备这一轮（多端同一份内核合同）。
   * 返回这条消息的编号（知道的话：业务服务当场给；本机的随事件回来，这里不知道）
   */
  readonly send: (conversationId: string, turn: TurnRequest) => Promise<string | undefined>;
  readonly cancel: (conversationId: string) => Promise<void>;
  /** remember：批准时勾了「本会话内同类操作不再询问」（只在 remembersApprovals 为真时会是 true） */
  readonly decide: (
    conversationId: string,
    approvalId: string,
    allow: boolean,
    remember: boolean,
  ) => Promise<void>;
  /**
   * 审批卡片上给不给「本会话内同类操作不再询问」：执行的一方能记住授权、之后自动放行时才给，不然勾了也没用。
   * 业务服务上执行的对话能（授权记在业务服务、宿主的审批应答者先查它）；不给按不能
   */
  readonly remembersApprovals?: boolean;
  /** 回答提问：questionId 是卡片的编号（官方日志里 ask_user_question 的工具调用 id） */
  readonly answer: (
    conversationId: string,
    questionId: string,
    answers: readonly QuestionAnswer[],
  ) => Promise<void>;
  /**
   * 限时提问的倒计时（照官方客户端的认领与到时）：取剩余时长、页面开着时续约认领、倒数到零时报到时。业务服务上执行的
   * 对话给；本机对话的提问是官方 legacy 模式（不限时），不给就按不限时显示。
   */
  readonly questionCountdown?: QuestionCountdown;
  /**
   * 排队栏（照官方 QueueDock）：回答过程中「完成后发送」的消息排在下一轮，能编辑、删除、插话发送。业务服务上执行的对话给；
   * 不给就不显示排队栏（排着的照旧在这一轮结束后发出去）。
   */
  readonly queue?: QueueActions;
  /** 输入框上方「正在进行的工作」：不给就只在这一轮进行中照事件显示，不能停 */
  readonly work?: WorkActions;
  /** 这段对话能用的 / 命令（执行的一方的官方命令服务列的）；不给就没有命令，/ 菜单里只有技能 */
  readonly commands?: (conversationId: string) => Promise<readonly ConversationCommand[]>;
  /** 执行一行 / 命令（不发给模型）；结果当场返回，也随事件回来画成命令气泡 */
  readonly runCommand?: (conversationId: string, line: string) => Promise<CommandOutcome>;
  /**
   * 长任务目标的自动续跑此刻开着没有（官方只记在执行的一方的内存里、不进会话日志，现取，见 useGoalArmed.ts）；
   * 不给就不知道，目标面板不显示「待继续」
   */
  readonly goalArmed?: (conversationId: string) => Promise<boolean>;
  /**
   * 执行插件的一方此刻装着哪些插件（包名）：新装的插件要过一会儿才换上的来源给（本机对话：创造模式刚装好一个，桌面端同步下来、
   * 本机宿主运行中换上，几秒钟）。业务服务已经列出来、这里还没换上的先不让打开，回答下方写「正在装上」。云端对话的会话下一句
   * 发出前就按新的插件集装上，不给
   */
  readonly pluginsReady?: () => Promise<readonly string[]>;
}

export interface ConversationSource {
  /** 对话的 source 字段；业务服务是 server */
  readonly id: string;
  /** 「在哪执行」里的名字与一句说明（例如「云端」「本机」） */
  readonly label: string;
  readonly description: string;
  readonly Icon?: ComponentType<SVGProps<SVGSVGElement>>;
  /** 是不是在业务服务上执行：只有它能预热（宿主上的对话与沙箱容器） */
  readonly server: boolean;
  /** 输入框里这里用不了的东西：置灰并说明原因 */
  readonly limits?: InputLimits;
  /** 选中这个来源时，「在哪执行」旁边的控件（例如选工作文件夹） */
  readonly Picker?: ComponentType;
  /** 会话页这段对话能在这里继续时，输入框下面「在哪执行」旁边的控件（例如本机对话的访问模式） */
  readonly Controls?: ComponentType<{ readonly conversationId: string }>;
  /** 新对话页的标题；不给用默认的「有什么可以帮你？」 */
  readonly welcome?: string;
  /** 输入框下面那行小字；不给用默认的 */
  readonly footnote?: string;
  /** 新对话页还不能发时的原因（例如还没选工作文件夹）：有原因时输入框不可用、占位文字写这句。是 hook，按 hook 的规矩调用 */
  readonly useBlocker?: () => string | null;
  /**
   * 新对话页先备一段空白对话（照 DSH 官方点「新会话」就有会话）：文件面板、@ 文件这些按会话查的官方接口，新对话页就能用。
   * active 是这个来源选中、能发；preset 是选的会话预设。返回备好的对话编号，还没备好、不用备是 null；新对话页拿它查文件、
   * 列「+」里的插件，开始时交给 start（StartInput.draft）。空白对话开始之前不进「最近」和搜索。
   * 是 hook，按 hook 的规矩调用：每个来源的都调，只有选中的那个 active 为真
   */
  readonly useDraft?: (active: boolean, preset: string | undefined) => string | null;
  /** 新对话页按了发送：建对话、发第一句（或执行 input.command）。建出来的都是业务服务里的对话，建好进 /chat/<编号>；
   *  执行命令时没有第一句 */
  readonly start: (
    input: StartInput,
  ) => Promise<{ readonly id: string; readonly firstMessage?: FirstMessage; readonly preset?: string }>;
  /** 新对话页的 / 命令（还没有对话，问不了执行的一方，按自己开着的插件列）；不给就只有技能，命令要对话开始以后才有 */
  readonly newCommands?: () => Promise<readonly ConversationCommand[]>;
  /**
   * 拖进输入框的文件写成什么文字（照官方 @file 语法的 @路径，模型自己去读）：执行的一方直接读得到这些文件时给（在用户电脑上
   * 执行的对话，文件就在这台电脑上，不传也不复制）。conversationId 是已有的对话，新对话页为 null。不给时拖进来的照旧当附件
   */
  readonly dropFiles?: (
    files: readonly File[],
    conversationId: string | null,
  ) => Promise<{ readonly mentions: readonly string[]; readonly skipped: readonly string[] }>;
  /**
   * 输入框的「+」在这里不是加附件，而是弹系统的选择框、选中的写成 @路径（同 dropFiles，不传也不复制）；取消了是空的。
   * 和 dropFiles 一起给（执行的一方直接读得到这台电脑上的文件时）
   */
  readonly pickFiles?: (
    conversationId: string | null,
  ) => Promise<{ readonly mentions: readonly string[]; readonly skipped: readonly string[] }>;
  /** 会话页的操作交给谁（每个来源都要给，云端的是 SERVER_ACTIONS） */
  readonly actions: ConversationActions;
  /** 这段对话里的文件（回答里的文件链接等）怎么读、转、存、打开。不在业务服务上执行的，确认这里能继续时才用；
   *  不给就只显示文字 */
  readonly files?: ConversationFiles;
}

/**
 * 云端对话文件上，扩展补的编辑能力（插槽 chat.files.server，例如在线 Office 编辑）：给了 edit，预览抽屉对能编辑的文件就是
 * 编辑器；没注册时云端文件只能预览。
 */
export type ServerFileEditing = Pick<
  ConversationFiles,
  'edit' | 'workingCopy' | 'editsDrafts' | 'saved' | 'editorChanges' | 'discardEdits' | 'prewarm'
>;

let serverFiles: { readonly from: readonly ServerFileEditing[]; readonly files: ConversationFiles } | null =
  null;

/** 云端对话的文件：业务服务那几样，加上扩展补的编辑。插槽每次给同一个数组，合出来的也是同一个对象（页面拿它当依赖） */
function filesOnServer(): ConversationFiles {
  const extra = slotItems('chat.files.server');
  if (serverFiles?.from !== extra) {
    serverFiles = {
      from: extra,
      files: extra.reduce<ConversationFiles>((files, item) => ({ ...files, ...item }), SERVER_FILES),
    };
  }
  return serverFiles.files;
}

export const SERVER_SOURCE: ConversationSource = {
  id: 'server',
  label: '云端',
  description: '在服务器上执行：能用知识库、问数和附件',
  Icon: Globe,
  server: true,
  start: (input) => startConversation(input),
  newCommands: () => listNewChatCommands(),
  actions: SERVER_ACTIONS,
  get files() {
    return filesOnServer();
  },
};

export const ELSEWHERE = '这段对话在创建它的电脑上执行，这里只能看';
const refuse = async (): Promise<never> => {
  throw new Error(ELSEWHERE);
};

/** 别处只读时的提示：说得出在哪台设备上（扩展登记的 chat.place）就写出来，说不出来照旧 */
export function elsewhere(device: string | null): string {
  return device ? `这段对话在「${device}」上执行，这里只能看` : ELSEWHERE;
}

/** 这段在用户设备上执行的对话在哪台设备上；没有扩展说得出、查失败都是 null（提示照旧，不因为它打不开对话） */
export async function deviceOf(conversationId: string): Promise<string | null> {
  const [place] = slotItems('chat.place');
  if (!place) return null;
  try {
    return await place.describe(conversationId);
  } catch {
    return null;
  }
}

/** 在用户设备上执行、而这里没有能接手的（网页、手机、没装对应扩展）：只读。 */
const READ_ONLY: ConversationSource = {
  id: DEVICE_SOURCE,
  label: '本机',
  description: '在创建它的电脑上执行',
  server: false,
  start: refuse,
  actions: {
    check: async (conversationId) => elsewhere(await deviceOf(conversationId)),
    send: refuse,
    cancel: refuse,
    decide: refuse,
    answer: refuse,
  },
};

/** 新对话能选的来源：云端在前，扩展登记的跟在后面。 */
export function startableSources(): readonly ConversationSource[] {
  return [SERVER_SOURCE, ...slotItems('chat.sources')];
}

/** 按对话的 source 字段找来源（会话页用）：在设备上执行而没人接手的只读；IM 平台这类标记照常是业务服务。 */
export function sourceOf(conversationSource: string | undefined): ConversationSource {
  const registered = slotItems('chat.sources').find((source) => source.id === conversationSource);
  if (registered) return registered;
  return conversationSource === DEVICE_SOURCE ? READ_ONLY : SERVER_SOURCE;
}
