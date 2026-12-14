/**
 * 我的定时任务（server/src/knowwork_server/schedules）：在对话里让智能体建的定时任务，列出、立即运行、暂停、恢复、删除。
 * 时间规则按种类只带那一种的字段（同内核合同 ScheduleTask）；时刻都是 UTC 的 ISO 字符串。
 */
import { request, seg } from './http';
import { isRecord, listOf, num, str, text } from './parse';
import { workspacePath } from './workspace';

export type ScheduleStatus = 'active' | 'paused' | 'ended';

export interface ScheduleRule {
  /** 官方时间规则的种类：after、at（一次性）、every、daily、weekly、cron、rrule */
  readonly kind: string;
  readonly everySeconds: number | null;
  readonly time: string | null;
  readonly timeZone: string | null;
  /** 周几（1 是周一，7 是周日） */
  readonly weekdays: readonly number[];
  readonly expression: string | null;
  readonly rrule: string | null;
}

export interface ScheduleTask extends ScheduleRule {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly status: ScheduleStatus;
  /** 下一次（结束了是最后一次） */
  readonly scheduledAt: string | null;
  /** 结果发到的对话（KnowWork 里是发起它的那段） */
  readonly conversationId: string | null;
  readonly conversationTitle: string | null;
  /** 那段对话删了：到点也投不出去 */
  readonly conversationGone: boolean;
  readonly lastDeliveredAt: string | null;
  /** 最近那次投递正在对话里排着或跑着 */
  readonly running: boolean;
  /** 两次投递之间有最小间隔，到这个时刻才能再立即运行 */
  readonly runBlockedUntil: string | null;
}

const STATUSES: readonly ScheduleStatus[] = ['active', 'paused', 'ended'];

function parseTask(value: unknown): ScheduleTask | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  if (!id) return undefined;
  const status = STATUSES.find((s) => s === value.status) ?? 'active';
  return {
    id,
    title: str(value.title) ?? '',
    prompt: str(value.prompt) ?? '',
    kind: str(value.kind) ?? '',
    status,
    scheduledAt: text(value.scheduled_at) ?? null,
    everySeconds: num(value.every_seconds) ?? null,
    time: text(value.time) ?? null,
    timeZone: text(value.time_zone) ?? null,
    weekdays: Array.isArray(value.weekdays)
      ? value.weekdays.filter((day): day is number => typeof day === 'number')
      : [],
    expression: text(value.expression) ?? null,
    rrule: text(value.rrule) ?? null,
    conversationId: text(value.conversation_id) ?? null,
    conversationTitle: typeof value.conversation_title === 'string' ? value.conversation_title : null,
    conversationGone: value.conversation_gone === true,
    lastDeliveredAt: text(value.last_delivered_at) ?? null,
    running: value.running === true,
    runBlockedUntil: text(value.run_blocked_until) ?? null,
  };
}

const path = (tail = '') => workspacePath(`/me/schedules${tail}`);

export async function listMySchedules(): Promise<readonly ScheduleTask[]> {
  const body = await request<unknown>(path());
  return listOf(isRecord(body) ? body.items : undefined, parseTask);
}

export function runSchedule(id: string): Promise<unknown> {
  return request(path(`/${seg(id)}/run`), { method: 'POST' });
}

export function setScheduleActive(id: string, active: boolean): Promise<unknown> {
  return request(path(`/${seg(id)}/${active ? 'resume' : 'pause'}`), { method: 'POST' });
}

export function deleteSchedule(id: string): Promise<unknown> {
  return request(path(`/${seg(id)}`), { method: 'DELETE' });
}
