import { describe, expect, it } from 'vitest';
import type { ScheduleTask } from '../../api/schedules';
import { activeSchedulesByConversation, orderForHover } from './scheduleFacts';

const task = (id: string, extra: Partial<ScheduleTask> = {}): ScheduleTask => ({
  id,
  title: id,
  prompt: '',
  kind: 'daily',
  status: 'active',
  scheduledAt: '2026-12-20T01:00:00Z',
  everySeconds: null,
  time: '09:00',
  timeZone: 'Asia/Shanghai',
  weekdays: [],
  expression: null,
  rrule: null,
  conversationId: 'c1',
  conversationTitle: null,
  conversationGone: false,
  lastDeliveredAt: null,
  running: false,
  runBlockedUntil: null,
  ...extra,
});

describe('会话行的定时任务（照官方 selectSessionScheduleFacts、orderScheduleRecords）', () => {
  it('只算在跑的、投回这段对话的；暂停、结束、对话删了的不算', () => {
    const byConversation = activeSchedulesByConversation([
      task('a'),
      task('b', { conversationId: 'c2' }),
      task('paused', { status: 'paused' }),
      task('ended', { status: 'ended' }),
      task('gone', { conversationGone: true }),
      task('nowhere', { conversationId: null }),
    ]);
    expect(byConversation.get('c1')?.map((item) => item.id)).toEqual(['a']);
    expect(byConversation.get('c2')?.map((item) => item.id)).toEqual(['b']);
    expect(byConversation.size).toBe(2);
  });

  it('悬浮卡片里逾期的在前，其余按下次运行先后，一样时保持原来的顺序', () => {
    const now = Date.parse('2026-12-18T00:00:00Z');
    const ordered = orderForHover(
      [
        task('later', { scheduledAt: '2026-12-19T00:00:00Z' }),
        task('sooner', { scheduledAt: '2026-12-18T06:00:00Z' }),
        task('overdue', { scheduledAt: '2026-12-17T00:00:00Z' }),
        task('same', { scheduledAt: '2026-12-19T00:00:00Z' }),
      ],
      now,
    );
    expect(ordered.map((item) => item.id)).toEqual(['overdue', 'sooner', 'later', 'same']);
  });
});
