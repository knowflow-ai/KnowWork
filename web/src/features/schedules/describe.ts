/**
 * 定时任务的时间写成人话：「每周一、三 09:00」「每天 08:30」「每 15 分钟」。官方任务按种类带字段（api/schedules.ts）；
 * KnowWork 里智能体建的多半是 RRULE（多用户适配要求按时区写本地时间，见 runtime-host 的 multi-user/schedule.mjs），
 * 常见的几种（每天、每几天、每周几、每月几号、每几小时、每几分钟、只一次）照写，别的写「自定义」，不硬猜。
 */
import type { ScheduleRule } from '../../api/schedules';

const WEEKDAYS = ['', '一', '二', '三', '四', '五', '六', '日'];
const RRULE_DAYS: Readonly<Record<string, number>> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };
const CUSTOM = '自定义';

const days = (list: readonly number[]) => list.map((day) => WEEKDAYS[day] ?? '').join('、');
const pad = (value: number) => String(value).padStart(2, '0');

function everyText(seconds: number | null): string {
  if (!seconds || seconds <= 0) return CUSTOM;
  if (seconds % 86400 === 0) return `每 ${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

/** RRULE 里认得的键（按频率）；带了别的就写「自定义」 */
const KNOWN: Readonly<Record<string, readonly string[]>> = {
  MINUTELY: ['FREQ', 'INTERVAL'],
  HOURLY: ['FREQ', 'INTERVAL', 'BYMINUTE'],
  DAILY: ['FREQ', 'INTERVAL', 'BYHOUR', 'BYMINUTE', 'BYSECOND'],
  WEEKLY: ['FREQ', 'INTERVAL', 'BYDAY', 'BYHOUR', 'BYMINUTE', 'BYSECOND', 'WKST'],
  MONTHLY: ['FREQ', 'INTERVAL', 'BYMONTHDAY', 'BYHOUR', 'BYMINUTE', 'BYSECOND'],
};

function describeRrule(text: string): string {
  const line = /RRULE:([^\n\r]+)/.exec(text)?.[1];
  if (!line) return CUSTOM;
  const parts = Object.fromEntries(
    line.split(';').map((part) => {
      const [key = '', value = ''] = part.split('=');
      return [key.toUpperCase(), value.toUpperCase()];
    }),
  );
  if (parts.COUNT === '1') return '一次';
  const freq = parts.FREQ ?? '';
  const known = KNOWN[freq];
  const rest = Object.keys(parts).filter((key) => key !== 'COUNT' && key !== 'UNTIL');
  if (!known || rest.some((key) => !known.includes(key))) return CUSTOM;
  // 一天几个钟点（BYHOUR=9,18）这类写不成一句，算自定义
  if ([parts.BYHOUR, parts.BYMINUTE].some((value) => value !== undefined && !/^\d+$/.test(value)))
    return CUSTOM;
  const interval = Number(parts.INTERVAL ?? '1');
  if (!Number.isInteger(interval) || interval < 1) return CUSTOM;
  const start = /DTSTART(?:;[^:]*)?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/.exec(text);
  const hour = parts.BYHOUR ? Number(parts.BYHOUR) : start ? Number(start[4]) : undefined;
  const minute = parts.BYMINUTE ? Number(parts.BYMINUTE) : start ? Number(start[5]) : undefined;
  const at = hour === undefined || minute === undefined ? '' : ` ${pad(hour)}:${pad(minute)}`;
  if (freq === 'MINUTELY') return `每 ${interval} 分钟`;
  if (freq === 'HOURLY') return `每 ${interval} 小时`;
  if (freq === 'DAILY') return `${interval === 1 ? '每天' : `每 ${interval} 天`}${at}`;
  if (freq === 'WEEKLY') {
    if (interval !== 1) return CUSTOM;
    const byDay = (parts.BYDAY ?? '').split(',').filter(Boolean);
    if (byDay.length === 0 && start) {
      const weekday = new Date(
        Date.UTC(Number(start[1]), Number(start[2]) - 1, Number(start[3])),
      ).getUTCDay();
      return `每周${WEEKDAYS[weekday === 0 ? 7 : weekday]}${at}`;
    }
    const numbers = byDay.map((code) => RRULE_DAYS[code]);
    if (numbers.some((day) => day === undefined)) return CUSTOM;
    return `每周${days(numbers as number[])}${at}`;
  }
  if (interval !== 1 || !/^\d+$/.test(parts.BYMONTHDAY ?? '')) return CUSTOM;
  return `每月 ${Number(parts.BYMONTHDAY)} 日${at}`;
}

export function describeRule(rule: ScheduleRule): string {
  switch (rule.kind) {
    case 'after':
    case 'at':
      return '一次';
    case 'every':
      return everyText(rule.everySeconds);
    case 'daily':
      return rule.time ? `每天 ${rule.time}` : '每天';
    case 'weekly':
      return `每周${days(rule.weekdays)}${rule.time ? ` ${rule.time}` : ''}`;
    case 'cron':
      return rule.expression ? `自定义（${rule.expression}）` : CUSTOM;
    case 'rrule':
      return describeRrule(rule.rrule ?? '');
    default:
      return CUSTOM;
  }
}

/** 任务自己的时区：RRULE 取 DTSTART 的 TZID，每天、每周、Cron 取规则里的 time_zone；没有（每几分钟、一次性）为 undefined */
export function zoneOf(rule: {
  readonly kind: string;
  readonly timeZone?: string | null;
  readonly rrule?: string | null;
}) {
  if (rule.timeZone) return rule.timeZone;
  return /DTSTART;TZID=([^:;\n]+)/.exec(rule.rrule ?? '')?.[1];
}

/**
 * 下次几点、上次几点：今年的写「12-14 周一 09:00」，跨年的带上年份。按任务自己的时区写（和「多久一次」对得上），
 * 没有时区的按浏览器所在的时区；时区名认不出也退回浏览器的。
 */
export function formatWhen(iso: string | null, zone?: string, now = new Date()): string {
  if (!iso) return '—';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '—';
  const parts = (value: Date) => {
    const options: Intl.DateTimeFormatOptions = {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    };
    let format: Intl.DateTimeFormat;
    try {
      format = new Intl.DateTimeFormat('zh-CN', { ...options, timeZone: zone });
    } catch {
      format = new Intl.DateTimeFormat('zh-CN', options);
    }
    return Object.fromEntries(format.formatToParts(value).map((part) => [part.type, part.value]));
  };
  const when = parts(at);
  const day = `${when.month}-${when.day} ${when.weekday} ${when.hour}:${when.minute}`;
  return when.year === parts(now).year ? day : `${when.year}-${day}`;
}
