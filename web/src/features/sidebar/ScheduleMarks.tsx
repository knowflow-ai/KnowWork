/**
 * 会话行首的定时任务时钟与悬浮卡片里的任务（照官方 dsh-client-ui-schedule 0.2.3-alpha.4 的 SessionScheduleMark、
 * SessionScheduleHover；挑哪些任务、怎么排在 scheduleFacts.ts）。rowSlots.tsx 把它们放进官方会话区留的两个席位。
 */
import { useState } from 'react';
import type { ScheduleTask } from '../../api/schedules';
import { IconClockOutlineRegular } from '../../official/primitives';
import { describeRule, formatWhen, zoneOf } from '../schedules/describe';
import { HOVER_TASK_LIMIT, orderForHover } from './scheduleFacts';

/** 行首的时钟：点它不打开对话（官方：这一格不算行的点击区域）；读屏念「n 个定时任务」 */
export function ScheduleMark({ count }: { readonly count: number }) {
  return (
    <span
      className="kw-session-schedule-mark"
      data-session-schedule-mark=""
      onClick={(event) => event.stopPropagation()}
    >
      <IconClockOutlineRegular size={14} />
      <span className="kw-session-schedule-label">{`${count} 个定时任务`}</span>
    </span>
  );
}

/** 悬浮卡片里的任务：名字，下面是多久一次和下次几点（同定时任务页）；时刻按打开卡片那一下算，停着不跟着变 */
export function ScheduleHover({ tasks }: { readonly tasks: readonly ScheduleTask[] }) {
  const [now] = useState(() => Date.now());
  const ordered = orderForHover(tasks, now);
  const shown = ordered.slice(0, HOVER_TASK_LIMIT);
  const omitted = ordered.length - shown.length;
  return (
    <div className="kw-session-schedule-tasks" data-session-schedule-tasks="">
      {shown.map((task) => (
        <div className="kw-session-schedule-task" key={task.id}>
          <span className="kw-session-schedule-task-icon" aria-hidden="true">
            <IconClockOutlineRegular size={12} />
          </span>
          <span className="kw-session-schedule-task-body">
            <span className="kw-session-schedule-task-name">{task.title}</span>
            <span className="kw-session-schedule-task-timing">
              {`${describeRule(task)} · 下次 ${formatWhen(task.scheduledAt, zoneOf(task))}`}
            </span>
          </span>
        </div>
      ))}
      {omitted > 0 ? <div className="kw-session-schedule-omitted">{`另有 ${omitted} 个任务`}</div> : null}
    </div>
  );
}
