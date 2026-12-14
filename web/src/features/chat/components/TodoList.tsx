/**
 * 计划卡片：这一轮 Agent 用官方 todo_write 维护的任务表（2026-12-11 照设计稿改成卡片）。
 * 头一行写「计划 · 几步」，右边执行中写做到第几步、已用多久，结束后写做完了几步、用时；下面一条进度、每一步的状态。
 * 进行中的这一轮默认展开，结束后收成一行（照执行过程的克制做法），点开还能看每一步；单色，只用图标区分状态。
 */
import { useEffect, useState } from 'react';
import { CheckCircleFilled, ChevronDown, ChevronRight } from '@openai/apps-sdk-ui/components/Icon';
import { LoadingIndicator } from '@openai/apps-sdk-ui/components/Indicator';
import { formatDuration } from '../events/selectors';
import type { TodoStatus, TodoView } from '../events/types';

interface Props {
  readonly todos: readonly TodoView[];
  /** 这一轮还在执行：进行中的那项显示转圈，「已用」每秒走一次。 */
  readonly running: boolean;
  /** 这一轮的起止（毫秒），算用时；没有就不写 */
  readonly startedAt?: number;
  readonly endedAt?: number;
}

const STATUS_TEXT: Record<TodoStatus, string> = {
  pending: '未开始',
  in_progress: '进行中',
  completed: '已完成',
};

function StatusIcon({ status, running }: { readonly status: TodoStatus; readonly running: boolean }) {
  if (status === 'completed') return <CheckCircleFilled className="kw-todo-done" aria-hidden />;
  if (status === 'in_progress' && running) return <LoadingIndicator size={14} aria-hidden />;
  return <span className="kw-todo-dot" aria-hidden />;
}

/** 执行中每秒取一次时间（「已用」跟着走）；结束了就不再走 */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

function progressText(todos: readonly TodoView[], running: boolean, elapsed: number | undefined): string {
  const done = todos.filter((todo) => todo.status === 'completed').length;
  const current = todos.findIndex((todo) => todo.status === 'in_progress');
  const step = current >= 0 ? current + 1 : Math.min(done + 1, todos.length);
  const where =
    done === todos.length
      ? `已完成 ${done} 步`
      : running
        ? `做到第 ${step} 步`
        : `完成 ${done}/${todos.length} 步`;
  if (elapsed === undefined || elapsed < 1000) return where;
  return `${where} · ${running ? '已用' : '用时'} ${formatDuration(elapsed)}`;
}

export function TodoList({ todos, running, startedAt, endedAt }: Props) {
  const [open, setOpen] = useState<boolean>();
  const now = useNow(running);
  if (todos.length === 0) return null;
  const expanded = open ?? running;
  const done = todos.filter((todo) => todo.status === 'completed').length;
  const end = running ? now : (endedAt ?? now);
  const elapsed = startedAt === undefined ? undefined : end - startedAt;
  return (
    <section className="kw-plan" aria-label="计划">
      <button
        type="button"
        className="kw-plan-head"
        aria-expanded={expanded}
        onClick={() => setOpen(!expanded)}
      >
        <span className="kw-plan-title">计划 · {todos.length} 步</span>
        <span className="kw-plan-progress">{progressText(todos, running, elapsed)}</span>
        {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
      </button>
      {expanded ? (
        <>
          <div
            className="kw-plan-bar"
            role="progressbar"
            aria-label="完成了几步"
            aria-valuemin={0}
            aria-valuemax={todos.length}
            aria-valuenow={done}
          >
            <div style={{ width: `${(done / todos.length) * 100}%` }} />
          </div>
          <ol className="kw-todo-list" aria-label="计划">
            {todos.map((todo, index) => (
              <li
                // 官方整表替换、条目没有 id；同一轮里内容不重复（官方校验），序号加内容足够稳定
                key={`${index}-${todo.content}`}
                className={`kw-todo-item is-${todo.status}`}
                aria-label={`${todo.content}（${STATUS_TEXT[todo.status]}）`}
              >
                <StatusIcon status={todo.status} running={running} />
                <span className={todo.status === 'in_progress' && running ? 'kw-shimmer' : undefined}>
                  {todo.content}
                </span>
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </section>
  );
}
