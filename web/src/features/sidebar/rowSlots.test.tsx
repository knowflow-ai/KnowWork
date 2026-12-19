import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ScheduleTask } from '../../api/schedules';
import { makeRenderSlot } from './rowSlots';

const task = (id: string, scheduledAt: string): ScheduleTask => ({
  id,
  title: id,
  prompt: '',
  kind: 'daily',
  status: 'active',
  scheduledAt,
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
});

describe('会话行悬浮卡片里的定时任务（照官方 SessionScheduleHover）', () => {
  it('列这段对话在跑的任务：名字、多久一次与下次几点，最多两个，多的说还有几个；没有任务的对话什么都不放', () => {
    const renderSlot = makeRenderSlot({
      actions: {} as never,
      lookup: () => undefined,
      pinned: new Set(),
      archived: new Set(),
      grouped: new Set(),
      schedules: new Map([
        [
          'c1',
          [
            task('晚报', '2099-12-20T11:00:00Z'),
            task('早报', '2099-12-20T01:00:00Z'),
            task('周报', '2099-12-25T01:00:00Z'),
          ],
        ],
      ]),
    }) as unknown as (name: string, props: object) => React.ReactNode;
    const { unmount } = render(<>{renderSlot('sidebar.session.row.hover', { sessionId: 'c1' })}</>);
    // 按下次运行先后：早报、晚报，周报收进「另有 1 个任务」
    expect(screen.getAllByText(/^(早报|晚报|周报)$/).map((node) => node.textContent)).toEqual([
      '早报',
      '晚报',
    ]);
    expect(screen.getAllByText(/每天 09:00 · 下次/)).toHaveLength(2);
    expect(screen.getByText('另有 1 个任务')).toBeInTheDocument();
    unmount();
    const { container } = render(<>{renderSlot('sidebar.session.row.hover', { sessionId: 'c2' })}</>);
    expect(container).toBeEmptyDOMElement();
  });
});
