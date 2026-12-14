/** 审计页的选项与显示文字。 */
import type { Tone } from '../../../ui/StatusDot';

export const ACTOR_OPTIONS = [
  { value: 'human', label: '人' },
  { value: 'agent', label: '智能体' },
  { value: 'system', label: '系统' },
] as const;

/** 按类别筛（服务端 audit/categories.py）：「全部」不含内部调用 */
export const CATEGORY_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'login', label: '登录与凭据' },
  { value: 'permission', label: '权限变更' },
  { value: 'config', label: '配置变更' },
  { value: 'data', label: '对话与数据' },
  { value: 'tool', label: '工具与审批' },
  { value: 'internal', label: '内部调用' },
] as const;

export type CategoryChoice = (typeof CATEGORY_OPTIONS)[number]['value'];

export function categoryLabel(value: string): string {
  return CATEGORY_OPTIONS.find((o) => o.value === value)?.label ?? value;
}

export const RANGE_OPTIONS = [
  { value: '1', label: '最近 24 小时' },
  { value: '7', label: '最近 7 天' },
  { value: '30', label: '最近 30 天' },
  { value: 'all', label: '保留期内全部' },
] as const;

export const RESULT_OPTIONS = [
  { value: 'success', label: '成功' },
  { value: 'denied', label: '被拒绝' },
  { value: 'failed', label: '失败' },
] as const;

export const RESULT_BADGE: Readonly<Record<string, { readonly status: Tone; readonly text: string }>> = {
  success: { status: 'success', text: '成功' },
  denied: { status: 'warning', text: '被拒绝' },
  failed: { status: 'error', text: '失败' },
};

export function actorTypeLabel(value: string): string {
  return ACTOR_OPTIONS.find((o) => o.value === value)?.label ?? value;
}

const DIRECTION_LABELS: Readonly<Record<string, string>> = {
  input: '输入',
  output: '输出',
  tool_args: '工具参数',
};

export interface DetailLine {
  readonly label: string;
  readonly value: string;
}

function plain(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return value.map(plain).join('、');
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** 敏感词拦截的详情：方向（工具参数带上工具名）、命中词（多了写「等 N 个」）、策略第几版。不记原文 */
function blockedLines(detail: Readonly<Record<string, unknown>>): readonly DetailLine[] {
  const direction = DIRECTION_LABELS[String(detail.direction)] ?? plain(detail.direction);
  const words = Array.isArray(detail.words) ? detail.words.map(String) : [];
  const total = typeof detail.word_count === 'number' ? detail.word_count : words.length;
  return [
    { label: '方向', value: detail.tool ? `${direction}：${plain(detail.tool)}` : direction },
    { label: '命中词', value: `${words.join('、')}${total > words.length ? ` 等 ${total} 个` : ''}` },
    { label: '策略版本', value: `第 ${plain(detail.policy_version)} 版` },
  ];
}

/** 详情里常见的键（中间件记的请求方法与接口、智能体调工具记的工具名与风险等级……）写中文，别的照原名 */
const DETAIL_KEYS: Readonly<Record<string, string>> = {
  method: '请求方法',
  route: '接口',
  toolName: '工具',
  risk: '风险等级',
  actionId: '动作回执',
  agentSessionId: '智能体会话',
  argsDigest: '参数摘要',
  code: '错误码',
};

/** 一条审计的详情：认得的动作按中文排好，别的列出键（常见的写中文）和值 */
export function detailLines(
  action: string,
  detail: Readonly<Record<string, unknown>>,
): readonly DetailLine[] {
  if (action === 'content_safety.blocked') return blockedLines(detail);
  return Object.entries(detail).map(([key, value]) => ({
    label: DETAIL_KEYS[key] ?? key,
    value: plain(value),
  }));
}
