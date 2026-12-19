/**
 * 业务服务的对话列表 → 官方左栏组件要的数据（官方的会话就是我们的对话，编号同一个）：
 * - 会话列表 SessionListState（官方会话控制器的形状）：当前打开的那段记 retainedBy.mainView（官方靠它认当前行）；
 * - 会话状态表（官方 session-status 的四个字段）：我们的 running、waiting、unread、failed 存在库里（conversations/states.py），
 *   waiting 的 approval / input / plan 对官方的 approval / question / plan-review；
 * - 置顶、归档清单：按人存在对话上（pinnedAt、archivedAt），置顶最近的在前、归档按先后（同官方）。
 * 只有纯函数，组件那边按渲染时的数据调。
 */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { ConversationSummary } from '../../api/conversations';

// 官方会话编号是带品牌的字符串，我们的对话编号就是它（同一个编号空间）
const sid = (id: string) => id as unknown as SessionId;
/** 官方靠 retainedBy.mainView 认当前行（这个来源是官方界面包往类型里扩的，我们没装那个包） */
const MAIN_VIEW = { mainView: 1 } as unknown as SessionSummary['retainedBy'];
const NOT_RETAINED = {} as SessionSummary['retainedBy'];

/** 本机文件夹里的对话（桌面端）带的工作目录：悬浮卡片上显示 */
export type CwdOf = (conversationId: string) => string | undefined;

const PENDING: Readonly<Record<NonNullable<ConversationSummary['waiting']>, string>> = {
  approval: 'approval',
  input: 'question',
  plan: 'plan-review',
};

const timeOf = (value: string | null): number => {
  const parsed = value === null ? Number.NaN : Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
};

/** 同一段对话在几页、置顶列表里都出现时只留一份（先出现的为准：列表里的比置顶列表里的新） */
export function mergeConversations(
  ...lists: readonly (readonly ConversationSummary[])[]
): readonly ConversationSummary[] {
  const seen = new Set<string>();
  return lists.flat().filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function summaryOf(item: ConversationSummary, currentId: string | undefined, cwdOf: CwdOf): SessionSummary {
  const cwd = cwdOf(item.id);
  return {
    id: sid(item.id),
    title: item.title,
    displayTitle: item.title,
    ...(cwd === undefined ? {} : { cwd }),
    running: item.running,
    retainedBy: item.id === currentId ? MAIN_VIEW : NOT_RETAINED,
    blank: false,
    updatedAt: timeOf(item.updatedAt),
  };
}

/** 官方会话列表：ids 照列表顺序（最近有动静的在前，官方按 updatedAt 自己排） */
export function toSessionList(
  items: readonly ConversationSummary[],
  currentId: string | undefined,
  loading: boolean,
  cwdOf: CwdOf = () => undefined,
): SessionListState {
  return {
    ids: items.map((item) => sid(item.id)),
    byId: Object.fromEntries(
      items.map((item) => [item.id, summaryOf(item, currentId, cwdOf)]),
    ) as SessionListState['byId'],
    phase: (loading ? 'loading' : 'ready') as SessionListState['phase'],
    projectionsBySession: {},
  };
}

/** 官方会话状态表；已归档的不提醒（官方：归档行不显示提醒，状态只在悬浮卡片上） */
export function toStatusSnapshot(items: readonly ConversationSummary[]): SessionStatusSnapshot {
  return new Map(
    items.map((item): [SessionId, SessionStatus] => [
      sid(item.id),
      {
        running: item.running,
        pendingInteraction: (item.waiting === null
          ? undefined
          : { kind: PENDING[item.waiting] }) as SessionStatus['pendingInteraction'],
        completionUnread: item.unread,
        completionFailed: item.unread && item.failed,
      },
    ]),
  );
}

/** 置顶（最近置顶的在前）、归档（按归档先后）的编号清单，同官方工作区控制器给的两份 */
export function organization(items: readonly ConversationSummary[]): {
  readonly pinnedSessionIds: readonly string[];
  readonly archivedSessionIds: readonly string[];
} {
  const pinned = items.filter((item) => item.pinnedAt !== null && item.archivedAt === null);
  const archived = items.filter((item) => item.archivedAt !== null);
  return {
    pinnedSessionIds: [...pinned]
      .sort((a, b) => timeOf(b.pinnedAt) - timeOf(a.pinnedAt))
      .map((item) => item.id),
    archivedSessionIds: [...archived]
      .sort((a, b) => timeOf(a.archivedAt) - timeOf(b.archivedAt))
      .map((item) => item.id),
  };
}
