/**
 * 前端插槽：扩展模块的前端包把菜单项、页面、设置分区注册到命名插槽，核心页面按插槽渲染；
 * 开源构建时所有插槽为空，界面上没有任何扩展的入口。与后端的扩展加载（server/src/knowwork_server/extensions）同一思路。
 *
 * 注册入口是别名 @knowwork/extensions：默认指向 ./none.ts；构建带扩展的镜像时设环境变量 KNOWWORK_WEB_EXTENSIONS
 * 指向扩展包的入口文件（见 vite.config.ts），它导出 install(register)。开源代码里不 import 任何扩展；
 * 扩展包反过来经别名 @knowwork/web 用核心的组件、接口与工具（同一份 React 与组件库）。
 * 注册在第一次查询插槽时才发生（不靠入口文件 import 一次），单独渲染组件的测试里也拿得到。
 * 前端插槽只决定显示什么；扩展有没有授权由后端判定，没授权时它的接口不存在。
 * 带扩展的镜像里扩展的前端包总是在的，授权里没有的扩展也注册了入口：注册时标上条目属于哪个扩展，查插槽时按
 * 「本部署启用了哪些扩展」（当前用户信息里带着，登录守卫拿到后设进来）过滤，没启用的扩展不在界面上留一个点开就
 * 加载失败的菜单。扩展的页面（路由）在建路由表时还不知道启用了哪些，照样挂着，打开时没启用就跳回首页。
 * 还不知道启用了哪些（单独渲染组件的测试、服务端没给）时全部显示。
 */
import { createElement, type ComponentType, type ReactNode, type SVGProps } from 'react';
import { Navigate, type RouteObject } from 'react-router';
import { install } from '@knowwork/extensions';
import type { PreviewFile } from '../features/preview/FilePreview';
import type { RowAction } from '../features/admin/common';
import type { NavItem } from '../layout/nav';
import type { TabItem } from '../ui/Tabs';
import type { Mention } from '../api/mentions';
import type { ConversationSource, ServerFileEditing } from '../features/chat/sources';

export interface AdminNavEntry {
  /** 插进哪个分组（管理后台侧栏的分组名，如「智能体与能力」）；没有这个分组就新起一组，排在系统设置之前 */
  readonly group: string;
  readonly item: NavItem;
  /** 组内位置：插在第几项之前，不给就放在组尾 */
  readonly before?: number;
}

export interface CitationPreviewer {
  /** 处理哪个知识源的引用（引用里的 sourceId） */
  readonly sourceId: string;
  /** 文档引用 → 能在预览抽屉里打开的文件；文档没了或没有权限时返回 null。点开时才调，按当时的权限判定 */
  readonly resolve: (docRef: string) => Promise<PreviewFile | null>;
}

/** 问答大盘知识库表里，某个知识源的知识库那一行可以挂的动作（例如扩展自己的改进页）。 */
export interface InsightsBaseAction {
  readonly sourceId: string;
  readonly label: string;
  /** 知识源内的知识库 id → 站内链接 */
  readonly to: (kbId: string) => string;
}

/** 授权页知识库树里的一个节点：resource 是授权用的完整资源（`类型:id`），name 是这一层的名字。 */
export interface GrantTreeNode {
  readonly resource: string;
  readonly name: string;
  readonly children: readonly GrantTreeNode[];
  /** 只是分组、不能授权（例如「共享给本空间」），不给就是能选 */
  readonly selectable?: boolean;
}

export interface KnowledgeTree {
  /** 哪个知识源（和知识库列表接口的 source_id 一致）：授权页里这个知识源下按这棵树显示，不再平铺 */
  readonly sourceId: string;
  /** 树里出现的、内置以外的资源类型的中文名（授权列表显示类型用），例如按目录授权的那种 */
  readonly types: Readonly<Record<string, string>>;
  /** 这个知识源下当前管理员看得到的层级（目录、知识库）；授权页打开时取 */
  readonly load: () => Promise<readonly GrantTreeNode[]>;
}

/** 扩展登记的一类可授权资源（平铺、没有上级，例如数据源）：授权页的「资源类型」里多一项，选资源时按 load 列出。
 * 后端要在同名类型上登记过（AccessCore.add_resource_types），不然授权接口不认。 */
export interface GrantResourceType {
  /** 资源类型，同后端登记的，如 data_source */
  readonly type: string;
  readonly label: string;
  /** 三档在这类资源上各是什么意思（如「使用：问数；编辑：建模」），显示在授权对话框的「权限」下面 */
  readonly help?: string;
  /** 授权列表里这类资源的图标（组件库的图标，和这类资源在别处用的一样） */
  readonly icon?: ReactNode;
  /** 能授权的资源；授权页打开时取 */
  readonly load: () => Promise<readonly { readonly id: string; readonly name: string }[]>;
  /** 这类资源能授哪几档（例如专家只有使用、编辑）；不给就是使用、编辑、管理三档 */
  readonly actions?: readonly ('use' | 'edit' | 'owner')[];
}

/** 结果卡片（出处那一张）上的一个操作，例如「存为可信查询」：工具在卡片里写上操作名与 ref，前端按名字找这里登记的组件，
 * 组件自己画按钮、弹窗，自己调扩展的接口（接口判权）。question 是这一轮用户的提问。 */
export interface CardActionItem {
  readonly name: string;
  /** replace：把这张结果卡片换成新的结果（卡片协议同回答里的 presentation），例如扩展的「改条件」重查以后 */
  readonly Component: ComponentType<{
    readonly reference: string;
    readonly question: string;
    readonly replace?: (presentation: unknown) => void;
  }>;
}

/** 结果表上点了能下钻的一个值（表格卡片的 drill）：组件自己画对话框、调扩展的接口，查好了用 replace 把这张结果卡片
 * 换成新的结果；onClose 是取消或做完。column 是点的那一列（列名）、label 是它的表头，value 是点的值（原样，空值是 null）。 */
export interface CardDrillItem {
  readonly name: string;
  readonly Component: ComponentType<{
    readonly reference: string;
    readonly column: string;
    readonly label: string;
    readonly value: string | number | boolean | null;
    readonly replace: (presentation: unknown) => void;
    readonly onClose: () => void;
  }>;
}

/** 输入框外左上角的一小段（例如问数的范围条「问数范围：销售库 · 第 3 版」）。conversationId 没有时是新对话；
 * running 是这一轮在不在跑（一轮开始、结束时组件可以重取自己的状态，例如 @ 改了范围）。组件自己按回答方式决定显示不显示，
 * 自己调扩展的接口。嵌在别的页面里、固定了回答方式的输入框不显示这一行。 */
/**
 * 使用端侧栏「最近会话」上面由扩展画的分组（例如桌面端按这台电脑上的工作区分组本机对话）。收起侧栏时不画。
 * useGrouped 给出已经画在这些分组里的对话：「最近会话」不再重复列它们（相当于剩下的「未分组」）。
 */
/** 左栏的一个本机文件夹（桌面端）：同 DSH 官方工作区（WorkspaceView）的形状，sessionIds 是归在它下面的对话编号 */
export interface SidebarWorkspace {
  readonly workspaceId: string;
  /** 主目录：新对话在这里开 */
  readonly path: string;
  /** 全部文件夹，主目录在最前 */
  readonly folders: readonly string[];
  readonly title: string;
  readonly sessionIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * 左栏会话区的本机文件夹（桌面端扩展给）：官方会话区按它们分组，组上的新建、
 * 重命名、移除、在文件管理器里显示，区头的「添加文件夹」都交给这里。网页端没有，会话区固定平铺。
 * useWorkspaces 是钩子（每次渲染都调，扩展在里面自己取数）。
 */
export interface SidebarWorkspacesItem {
  readonly useWorkspaces: () => readonly SidebarWorkspace[];
  /** 本机的用户目录：悬浮卡片里路径的这一段写成 ~ */
  readonly home?: string;
  /** 在这个文件夹里开新对话：扩展先记下文件夹，交回新对话页的地址 */
  readonly newSessionPath?: (workspaceId: string) => string;
  /** 区头「添加文件夹」：扩展自己弹选文件夹并登记；没有时区头不给这个按钮 */
  readonly addWorkspace?: () => Promise<unknown>;
  readonly renameWorkspace?: (workspaceId: string, title: string) => Promise<void>;
  /** 编辑工作区里增减文件夹、换主目录；没有时只能改名 */
  readonly folderActions?: {
    /** 弹系统的选文件夹；取消是 null */
    readonly pick: () => Promise<string | null>;
    /** 整份替换：invalid 是有文件夹不存在或不是文件夹，gone 是工作区已经不在了 */
    readonly save: (workspaceId: string, folders: readonly string[]) => Promise<'saved' | 'invalid' | 'gone'>;
    /** 其中此刻用不了的 */
    readonly unavailable: (folders: readonly string[]) => Promise<readonly string[]>;
  };
  /** 只移除登记：文件夹、文件、对话都不动 */
  readonly removeWorkspace?: (workspaceId: string) => Promise<void>;
  /** 在文件管理器里显示；revealLabel 是菜单上的叫法（「在访达中显示」「打开文件夹」） */
  readonly revealWorkspace?: (workspaceId: string) => Promise<void>;
  readonly revealLabel?: string;
}

/** 新对话页输入框下面的一块（例如按当前回答方式给几个能直接问的问题）；ask 等同在输入框里打了这句、带着这些 @ 发出去 */
export interface ChatWelcomeItem {
  readonly Component: ComponentType<{
    readonly answerMode: string;
    readonly ask: (text: string, mentions: readonly Mention[]) => void;
  }>;
}

/**
 * 挂了范围的对话（例如专家对话）由扩展画的几块。组件自己判断这段对话归不归它管（调扩展自己的接口），不管就什么都不画；
 * 没注册顶部那块时，顶部只写范围的名字。
 */
/**
 * 在用户设备上执行的对话在哪台设备上（例如「李雷的 MacBook Pro」）：别处（网页、手机、另一台电脑）只能看、不能接着做时，
 * 提示里写出具体是哪台。说不出来（那台设备已经退出登录、没装扩展）时返回 null，提示照旧写「创建它的电脑」。
 */
export interface ChatPlaceItem {
  readonly describe: (conversationId: string) => Promise<string | null>;
}

export interface ChatScopeItem {
  /** 对话最上面一行（例如专家的头像、名字、详情），一直在 */
  readonly Bar?: ComponentType<{ readonly conversationId: string; readonly label: string }>;
  /** 还没问过时和输入框一起居中、摆在输入框上面的一块（开场白、快捷提问）；ask 等同在输入框里打了这句发出去 */
  readonly Intro?: ComponentType<{ readonly conversationId: string; readonly ask: (text: string) => void }>;
  /** 输入框下面那行小字（例如能查哪些数据）；不归它管的对话画 fallback */
  readonly Footnote?: ComponentType<{ readonly conversationId: string; readonly fallback: string }>;
}

/**
 * 会话预设（照官方：一段会话选一种 Agent 预设，模式选择器里有创造模式）：回答方式下拉里的一项，名字和说明照回答方式那样显示。
 * 新对话页能选（选了按智能体答、建对话时带上），已有的预设对话固定显示它。预设由宿主的环境层登记，扩展在这里给它起名；
 * 没登记的预设不出现在下拉里
 */
/**
 * 扩展登记的回答方式在输入框下拉里用的图标（按回答方式的 id，服务端经扩展合同登记的那一种）。不登记就用一个通用的对话图标；
 * 原来一律用插件图标，和插件撞（问数看着像插件）
 */
export interface AnswerModeIconItem {
  readonly id: string;
  readonly Icon: ComponentType<SVGProps<SVGSVGElement>>;
}

export interface ChatPresetItem {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  /** 选了它时新对话页输入框的占位文字 */
  readonly placeholder?: string;
  /**
   * 这个人现在在这里能不能用：server 是新对话在不在业务服务上执行（假是在用户电脑上，例如本机），例如创造模式只在本机、
   * 还要空间允许给本机对话装个人插件。新对话页按它决定列不列；不给就是都能用。
   * 已经建好的对话不看它（预设在建对话时定了）
   */
  readonly available?: (server: boolean) => Promise<boolean>;
}

/**
 * 扩展登记的技能类型的预览（例如照它的结构化定义画出来），按清单里的类型（kind）认：审核抽屉里放在正文对比上面，
 * 技能详情里放在清单上面。没登记的类型照普通技能显示。
 */
export interface KindPreview {
  readonly kind: string;
  readonly Component: ComponentType<{
    /** 这份清单（提交的、技能当前的）冻结的类型定义 */
    readonly definition: Readonly<Record<string, unknown>>;
    /** 审核更新时空间里已有那份的类型定义（用来对比）；别的地方是 null */
    readonly before: Readonly<Record<string, unknown>> | null;
  }>;
}

/** 技能页「已安装」最后面扩展加的一块 */
export interface MySkillsExtra {
  readonly Component: ComponentType<{ readonly keyword: string }>;
}

/**
 * 扩展给技能页「已安装」分出的一组（例如系统替本人学来的技能）：单独一段排在后面（label，标题下面一行 note），其余的照常在前；
 * 卡片灰字那行前面加 marks 给的字（和灰字同一分量）。是个钩子（照 GoalPanelOwner.useOwns，登记表启动时就定了，每次渲染
 * 调的个数和顺序都一样），扩展在里面取自己的数据；还没取到、或这一组是空的时返回 undefined，页面不分段。只认第一个登记的。
 */
export interface MySkillsGroup {
  readonly useGroup: () =>
    | {
        readonly label: string;
        readonly note?: ReactNode;
        readonly ids: ReadonlySet<string>;
        readonly marks?: (skillId: string) => readonly string[];
      }
    | undefined;
}

/** 技能页「添加」菜单里扩展加的一项。useAdd 是钩子（同 MySkillsGroup.useGroup）；点了要弹对话框的，经 dialog 给出来 */
export interface SkillAddItem {
  readonly label: string;
  readonly useAdd: () => { readonly onSelect: () => void; readonly dialog?: ReactNode };
}

/**
 * 技能卡片、管理后台技能行尾「…」里扩展加的动作，排在内置的前面。useActions 是钩子（同上），整个列表只调一次；actionsOf 按
 * 技能给动作，kind 是扩展登记的技能类型（普通技能没有），不给就是空的。
 */
export interface SkillItemActions {
  readonly useActions: () => {
    readonly actionsOf: (skill: {
      readonly id: string;
      readonly name: string;
      readonly kind?: string;
    }) => readonly RowAction[];
    readonly dialog?: ReactNode;
  };
}

/**
 * 插件自带的设置页（在 DSH 官方客户端里的）在哪个地址：卡片「…」里的「设置」去那里。只有本机宿主上有官方客户端，
 * 网页端打不开，不放。
 */
export interface PluginPageOpener {
  /** 这里打不打得开：打不开时卡片不放 */
  readonly usable: () => boolean;
  readonly to: (name: string, title: string) => string;
}

/** 去一段新对话：地址和带进去的路由状态 */
export interface ChatStart {
  readonly to: string;
  readonly state: unknown;
}

/**
 * 在自己的电脑上装插件（桌面端）：有能用的，插件页右上角才有「添加」。登记、检查在业务服务，装由 sync 去做；
 * create、edit 是「创建插件」「修改」开的那段对话。
 */
export interface PluginInstaller {
  readonly usable: () => boolean;
  /** 清单变了（装、卸、开关）：让这台电脑马上去对一次，不等它自己定时对 */
  readonly sync: () => Promise<void>;
  /** 只在这台电脑上跑的插件：它的页面调自己的后端。没给就不列这些插件的页面（旧版桌面端） */
  readonly call?: (
    plugin: string,
    method: string,
    args: readonly unknown[],
  ) => Promise<{ readonly value?: unknown; readonly error?: string }>;
  readonly create: ChatStart;
  readonly edit: (title: string) => ChatStart;
}

/**
 * 任何对话顶上由扩展画的一条（例如扩展的运行状态，点开看进度）：组件自己判断这段对话归不归它管（调扩展自己的接口），
 * 不管就什么都不画。running 是这一轮在不在跑：跑着时扩展可以勤一点刷新，空闲时不必轮询。新对话页不画。
 * 画在这段对话的文件链接范围里：组件里用 useFileOpener()（features/chat/components/fileLinkContext）点开这段对话的文件，
 * 和回答里的文件链接在同一个预览里打开。
 */
/**
 * 对话右边那栏里扩展画的一种视图（例如一次运行的进度面板）：和文件、插件的标签排在同一条标签上，窗口窄了改在抽屉里。
 * 扩展的组件里用 useFileOpener()?.openPane?.({ pane: key, id, title }) 打开；Component 画内容（铺满、自己滚），
 * Actions 画标签条右端的操作。记着的标签对不上已登记的视图（扩展卸了）就不显示。
 */
export interface ChatPaneItem {
  readonly key: string;
  readonly Icon: ComponentType<SVGProps<SVGSVGElement>>;
  readonly Component: ComponentType<{ readonly conversationId: string; readonly id: string }>;
  readonly Actions?: ComponentType<{ readonly conversationId: string; readonly id: string }>;
}

export interface ChatTopItem {
  readonly Component: ComponentType<{ readonly conversationId: string; readonly running: boolean }>;
}

/**
 * 扩展在这段对话里自己管进度（例如它用长任务目标在后台防半路停下、进度在 chat.top 里写）时，不显示长任务目标的面板，
 * 目标照常在后台续跑。是个钩子（照 OverviewTodoSource.useTodos，登记表启动时就定了，每次渲染调的个数和顺序都一样），
 * 扩展在里面自己判断这段对话归不归它管；有一个说 true 就不显示。
 */
export interface GoalPanelOwner {
  readonly useOwns: (conversationId: string) => boolean;
}

export interface ComposerTopItem {
  readonly Component: ComponentType<{
    readonly conversationId?: string;
    readonly answerMode: string;
    readonly running: boolean;
    /**
     * 让这个输入框暂时发不出去（例如本月额度用完了）：给一句原因，发送按钮不可点、悬停与按回车时说这句；null 是又能发了。
     * 只是界面上提前说，后端照样会拒；输入框里的字留着。
     */
    readonly block: (reason: string | null) => void;
  }>;
}

/** 扩展提供的工具在对话执行过程里怎么显示（同开源内置工具的 stepLabels）：「记住：回答用表格」而不是函数名。 */
export interface ToolPresentation {
  /** 工具名（同后端 ToolSpec.name） */
  readonly name: string;
  /** 给人看的名字，如「记住」 */
  readonly label: string;
  /** 参数里当目标显示的那一项，如 content；不给就用通用的参数摘要 */
  readonly target?: string;
  /**
   * 回答下方的一行说明（例如「已记住：回答用表格 · 管理记忆」），按这一轮里每次做完、没出错的调用算；
   * result 是工具结果的文字（可能截断），返回 null 不显示。执行过程默认收起，用户要知道的副作用放这里。
   */
  readonly notice?: (call: ToolCallDone) => ToolNotice | null;
  /**
   * 批准前给人看的明细（例如要发布的改动清单）：画在审批卡片里，代替通用的参数摘要；arguments 是调用参数（解析后）。
   * 审批照样由宿主发起、按钮照样是批准与拒绝，这里只管把要做的事写清楚
   */
  readonly approval?: ComponentType<{ readonly arguments: Readonly<Record<string, unknown>> }>;
}

export interface ToolCallDone {
  /** 调用参数（JSON 解析后；解析不了是空对象） */
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly result: string;
}

export interface ToolNotice {
  readonly text: string;
  /** 站内链接，例如 /settings?tab=memory */
  readonly link?: { readonly label: string; readonly to: string };
  /** 和哪个插件有关（插件编号，例如创造模式刚装好的）：它有右侧标签类的界面、这里能打开时，这一行带「打开」 */
  readonly plugin?: string;
  /** 这一步改了这个人的技能（例如创造模式刚装了一个）：页面让技能相关的缓存（输入框 @ 与 / 菜单、技能页）失效重取 */
  readonly changedSkills?: boolean;
}

/** 管理后台总览「需要处理」里的一项（数量为 0 的不显示）：几条什么事、一句细分、去哪处理 */
export interface OverviewTodo {
  readonly key: string;
  readonly count: number;
  /** 接在数字后面，例如「条知识缺口待处理」 */
  readonly label: string;
  readonly sub?: string;
  readonly to: string;
  /** 链接上的字，例如「去处理」 */
  readonly go: string;
}

/** 总览的待办来源：页面每次渲染都调 useTodos（照 SidebarWorkspacesItem.useWorkspaces，是个钩子，扩展在里面自己取数） */
export interface OverviewTodoSource {
  readonly useTodos: () => readonly OverviewTodo[];
}

/**
 * 审计页给扩展的动作配一句话：键是服务端路由用 audited() 声明的动作名（例如 library.check_now），值是句子模板，
 * {o} 换成对象（有名字写名字，没有写编号），{c} 换成所在的对话；模板里没写 {o} 的，对象接在句末
 */
export interface AuditSentences {
  readonly sentences: Readonly<Record<string, string>>;
}

/** 扩展的 API Key 权限范围（例如扩展的对外 MCP 端点要的）：后端照样认任何合格式的范围名，这里只管建 Key 时能选、列表里显示中文名。 */
export interface ApiKeyScopeItem {
  readonly value: string;
  readonly label: string;
}

/**
 * 给插件页面用的一组共享模块（例如 Ant Design）：插件在 dsh.client.external 里写了其中的名字才下载。
 * Wrap 套在用到它们的插件内容外面（例如让控件跟着产品的主题）。
 */
export interface PluginModules {
  readonly names: readonly string[];
  readonly load: () => Promise<{
    readonly exports: Readonly<Record<string, unknown>>;
    readonly Wrap?: ComponentType<{ readonly children: ReactNode }>;
  }>;
}

export interface ExtensionSlots {
  /** 给插件页面用的共享模块（见 PluginModules）；没登记的，用到它的插件页面打不开，提示缺少组件 */
  'plugins.modules': PluginModules;
  /** 使用端侧栏「新对话」下面的入口（例如知识库），按注册顺序排；空间管理员可以在「侧栏菜单」里另排（layout/menu.ts） */
  'app.nav': NavItem;
  /** 左栏会话区的本机文件夹（见 SidebarWorkspacesItem，只登记一份） */
  'app.sidebar.workspaces': SidebarWorkspacesItem;
  /** 左栏底部账号旁边的一个状态按钮（见 SidebarStatusItem） */
  'app.sidebar.status': SidebarStatusItem;
  /** 管理后台侧栏的菜单项 */
  'admin.nav': AdminNavEntry;
  /** 审计页里扩展动作的句子（见 AuditSentences） */
  'audit.sentences': AuditSentences;
  /** 管理后台总览「需要处理」里扩展自己的待办（例如知识缺口），排在内置的后面 */
  'admin.overview.todo': OverviewTodoSource;
  /** 管理后台「系统」分组的菜单项（只有系统管理员看得到，例如空间管理），排在「模型」后面 */
  'system.nav': NavItem;
  /** 管理后台的页面，path 相对 /admin */
  'admin.routes': RouteObject;
  /** 使用端的页面，path 相对 /（和对话页同一个外壳） */
  'app.routes': RouteObject;
  /** 个人设置页的标签页，排在内置标签页之后 */
  'settings.tabs': TabItem;
  /** 创建 API Key 时能选的权限范围，排在内置的后面（见 ApiKeyScopeItem）；列表里也按它显示中文名 */
  'settings.apiKeyScopes': ApiKeyScopeItem;
  /** 个人设置「我的用量」最上面的一块（例如本月额度）；没注册时只有用量明细 */
  'settings.usage.top': PanelItem;
  /** 插件页的「添加」：在自己电脑上装个人插件（例如桌面端） */
  'plugins.add': PluginInstaller;
  /** 插件自带的设置页在哪（装着、有设置页的才问） */
  'plugins.page': PluginPageOpener;
  /** 技能页右上角「添加」菜单里的项（例如扩展的「创建技能」），排在「上传技能包」前面 */
  'skills.add': SkillAddItem;
  /** 技能页自己的技能，卡片「…」里的动作（例如扩展的「修改」） */
  'skills.item.actions': SkillItemActions;
  /** 管理后台「技能」表空间技能行尾「…」里的动作（例如扩展登记的那种技能的编辑页入口） */
  'admin.skills.item.actions': SkillItemActions;
  /** 审核抽屉、技能详情里，扩展登记的技能类型的预览（按类型认） */
  'skills.kind.preview': KindPreview;
  /** 技能页「已安装」最后面扩展加的一块（例如扩展那种技能还没发布的草稿）；keyword 是搜索框里的字 */
  'skills.mine.extra': MySkillsExtra;
  /** 扩展给技能页「已安装」分出的一组：单独一段、卡片上加标记（见 MySkillsGroup） */
  'skills.mine.group': MySkillsGroup;
  /** 管理后台「模型」页的标签页（例如扩展自己的服务配置），排在内置标签页之后 */
  'admin.models.tabs': TabItem;
  /** 管理后台「技能」页的标签页（例如扩展自己的技能相关设置），排在内置标签页之后 */
  'admin.skills.tabs': TabItem;
  /** 管理后台「用量」页的标签页（例如额度），排在「统计」之后；没注册时用量页没有标签栏 */
  'admin.usage.tabs': TabItem;
  /** 对话里点引用时打开原文预览（按定位高亮）；没有注册的知识源仍跳它给的原文链接 */
  'citation.preview': CitationPreviewer;
  /** 授权页里某个知识源下的层级树（例如目录 → 知识库，可以按目录授权）；没注册的知识源平铺知识库 */
  'grants.knowledge': KnowledgeTree;
  /** 授权页里扩展自己的资源类型（例如数据源）；没注册时只有内置的几类 */
  'grants.resources': GrantResourceType;
  /** 问答大盘知识库表那一行的动作；没注册的知识源不显示 */
  'insights.base.action': InsightsBaseAction;
  /** 结果卡片上的操作（按操作名）；卡片里写了、这里没登记的不显示 */
  'chat.card.actions': CardActionItem;
  /** 结果表上点值往下钻（按表格卡片 drill 里的组件名）；没登记的表上的值不能点 */
  'chat.card.drill': CardDrillItem;
  /** 扩展提供的工具在执行过程里的显示名；没注册的照原名显示 */
  'chat.tools': ToolPresentation;
  /** 输入框外左上角的一小段；没注册时这一行不显示（回答方式在输入框底行） */
  'chat.composer.top': ComposerTopItem;
  /** 对话的数据来源（features/chat/sources.ts）：同一个对话页按来源换数据，例如在用户自己电脑上跑的会话 */
  'chat.sources': ConversationSource;
  /** 云端对话文件上补的编辑能力（例如在线 Office 编辑）；没注册时云端文件只能预览 */
  'chat.files.server': ServerFileEditing;
  /** 新对话页输入框下面的一块（建议问题这类）；没注册时什么都没有 */
  'chat.welcome': ChatWelcomeItem;
  /** 挂了范围的对话：顶部、还没问过时的开场、输入框下面那行字（例如专家对话）；没注册时顶部只显示范围的名字 */
  'chat.scope': ChatScopeItem;
  /** 会话预设的名字（按预设键，例如造插件的创造模式）；没登记的预设不标 */
  'chat.presets': ChatPresetItem;
  /** 扩展登记的回答方式的图标（按回答方式 id）；没登记的用通用的对话图标 */
  'chat.answerModes': AnswerModeIconItem;
  /** 任何对话顶上的一条（例如扩展的运行状态）；没注册时没有 */
  'chat.top': ChatTopItem;
  /** 扩展接管这段对话的进度显示时，输入框上方不显示长任务目标的面板；没注册时照常显示 */
  'chat.goal': GoalPanelOwner;
  /** 对话右边那栏里扩展的视图（例如运行进度）；没注册时没有 */
  'chat.pane': ChatPaneItem;
  /** 在用户设备上执行的对话在哪台设备上（别处只读时的提示用）；没注册时提示写「创建它的电脑」 */
  'chat.place': ChatPlaceItem;
  /** 管理后台「技能」页的「企业技能」页签（管企业技能本身：内容、发给哪些空间）：注册了、是系统管理员才有这个页签 */
  'admin.skills.enterprise': PanelItem;
  /** 「工具与 MCP」页的「企业」页签：注册了才有这个页签；系统管理员看到这里给的内容（管理企业 MCP 本身，连同本空间的设置），
   * 其他管理员看本空间的停用与给谁用 */
  'admin.tools.enterprise': PanelItem;
  /** 「品牌定制」配置里「设置」下面的一节（例如把品牌用到别的端）：条目自己带标题，没什么可做时什么都不画 */
  'admin.branding.sections': PanelItem;
}

/** 一块由扩展给出的页面内容。 */
export interface PanelItem {
  readonly children: ReactNode;
}

/**
 * 左栏底部账号旁边的状态按钮（位置同官方的更新按钮：设置入口旁边），没事时什么都不画。收起侧栏时放不下字，
 * 改画在「展开侧栏」按钮上，compact 为真，只画一个不能点的小圆点。
 */
export interface SidebarStatusItem {
  readonly Component: ComponentType<{ readonly compact: boolean }>;
}

export type SlotName = keyof ExtensionSlots;
/** extension：这一项属于哪个扩展（和后端扩展名一致）；那个扩展没启用时不显示。不给就一直显示。 */
export type Register = <K extends SlotName>(slot: K, item: ExtensionSlots[K], extension?: string) => void;

interface Entry {
  /** 注册的原物（去重用），和给页面的那份分开：页面路由给的是套了守卫的那份 */
  readonly original: unknown;
  readonly item: unknown;
  readonly extension?: string;
}

const ROUTE_SLOTS: ReadonlySet<SlotName> = new Set<SlotName>(['admin.routes', 'app.routes']);
const slots = new Map<SlotName, readonly Entry[]>();
const shown = new Map<SlotName, readonly unknown[]>(); // 过滤后的结果缓存：同一份启用名单下每次给同一个数组
const NONE: readonly never[] = []; // 空插槽每次都给同一个数组，页面拿它当依赖时不会每次重算
let installed = false;
let enabled: ReadonlySet<string> | null = null; // null：还不知道启用了哪些，全部显示

/** 扩展的页面：建路由表时还不知道启用了哪些，照样挂着；渲染时（已在登录守卫里，知道了）没启用就跳回首页。 */
function ExtensionRoute({
  extension,
  children,
}: {
  readonly extension: string;
  readonly children: ReactNode;
}) {
  return isExtensionEnabled(extension) ? children : createElement(Navigate, { to: '/', replace: true });
}

function gated(route: RouteObject, extension: string): RouteObject {
  return {
    ...route,
    element: createElement(ExtensionRoute, { extension, children: route.element }),
  } as RouteObject;
}

export const register: Register = (slot, item, extension) => {
  const entries = slots.get(slot) ?? [];
  if (entries.some((entry) => entry.original === item)) return;
  const shownItem = extension && ROUTE_SLOTS.has(slot) ? gated(item as RouteObject, extension) : item;
  slots.set(slot, [...entries, { original: item, item: shownItem, extension }]);
  shown.delete(slot);
};

/** 本部署启用了哪些扩展（当前用户信息里带着）；undefined 表示不知道（服务端没给），全部显示。 */
export function setEnabledExtensions(names: readonly string[] | undefined): void {
  const next = names === undefined ? null : new Set(names);
  const same =
    next === null
      ? enabled === null
      : enabled !== null && enabled.size === next.size && [...next].every((n) => enabled!.has(n));
  if (same) return;
  enabled = next;
  shown.clear();
}

/** 这个扩展是不是启用了；还不知道时按启用算。 */
export function isExtensionEnabled(name: string): boolean {
  return enabled === null || enabled.has(name);
}

function ensureInstalled(): void {
  if (installed) return;
  installed = true;
  install(register);
}

/** 插槽里注册的条目，按注册顺序；标了扩展、而那个扩展没启用的不给（页面路由除外，见 ExtensionRoute）。 */
export function slotItems<K extends SlotName>(slot: K): readonly ExtensionSlots[K][] {
  ensureInstalled();
  const cached = shown.get(slot);
  if (cached) return cached as readonly ExtensionSlots[K][];
  const entries = slots.get(slot);
  if (!entries) return NONE;
  const items = entries
    .filter(
      (entry) =>
        ROUTE_SLOTS.has(slot) || entry.extension === undefined || isExtensionEnabled(entry.extension),
    )
    .map((entry) => entry.item);
  shown.set(slot, items);
  return items as readonly ExtensionSlots[K][];
}
