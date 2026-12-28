/**
 * 输入框上方「正在进行的工作」：智能体派出去的子智能体、放在后台跑的命令，有在跑的才出现。收起是一行，点开一件一行（标题、
 * 正在做什么、跑了多久、停止），点一行就地看：子智能体看最近几步，后台任务看命令和最后的输出，一次看一件。
 * 外壳直接用官方待办面板的样式（TodoPanel.module.css，和下面的待办条是同一排）；停止照官方会话面板按两下，第一下变成确认、
 * 移开就恢复。官方把这份清单放在消息区右侧的浮动面板里，我们右侧是工作区、网页嵌入和手机也没那么宽，所以放在这里。
 */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import css from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/TodoPanel.module.css';
import { readableError } from '../../../api/http';
import { toast } from '../../../ui/toastStore';
import { formatDuration } from '../events/selectors';
import { stepTarget, toolLabel } from '../events/stepLabels';
import type { WorkView } from '../events/types';
import type { WorkActions } from '../sources';

const OUTPUT_REFRESH_MS = 2_000;

const DOT: Readonly<Record<WorkView['status'], StateDotState>> = {
  running: 'ongoing',
  done: 'done',
  failed: 'error',
  stopped: 'idle',
};
const STATUS: Readonly<Record<WorkView['status'], string>> = {
  running: '进行中',
  done: '已完成',
  failed: '没有完成',
  stopped: '已停止',
};

function heading(work: readonly WorkView[]): string {
  const count = (kind: WorkView['kind']) =>
    work.filter((item) => item.kind === kind && item.status === 'running').length;
  const parts = [
    ...(count('subagent') ? [`${count('subagent')} 个子智能体`] : []),
    ...(count('job') ? [`${count('job')} 个后台任务`] : []),
  ];
  return `${parts.join('、')}正在进行`;
}

const stepText = (step: WorkView['steps'][number]) => `${toolLabel(step.name)} ${stepTarget(step)}`.trim();

/** 展开着时每秒走一下的时钟，算「跑了多久」 */
function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function JobOutput({
  conversationId,
  item,
  actions,
}: {
  readonly conversationId: string;
  readonly item: WorkView;
  readonly actions: WorkActions | undefined;
}) {
  const running = item.status === 'running';
  const output = useQuery({
    queryKey: ['work-output', conversationId, item.id, running],
    queryFn: () =>
      actions?.output(conversationId, item.id) ?? Promise.resolve({ text: '', truncated: false }),
    enabled: actions !== undefined,
    refetchInterval: running ? OUTPUT_REFRESH_MS : false,
    retry: false,
  });
  const text = output.data?.text ?? '';
  return (
    <>
      <pre className="kw-work-pre">{item.label}</pre>
      {text ? (
        <pre className="kw-work-pre" aria-label="输出">
          {output.data?.truncated ? `…\n${text}` : text}
        </pre>
      ) : actions === undefined || output.isPending ? null : (
        <div>{running ? actions.noOutputYet : '没有输出'}</div>
      )}
    </>
  );
}

function StopButton({ title, onStop }: { readonly title: string; readonly onStop: () => Promise<void> }) {
  const [armed, setArmed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    try {
      await onStop();
    } catch (error) {
      toast.error(readableError(error, '没能停下来，请重试'));
      setStopping(false);
      setArmed(false);
    }
  };
  return (
    <Button
      color={armed ? 'danger' : 'secondary'}
      variant="outline"
      size="2xs"
      disabled={stopping}
      aria-label={`${armed ? '确认停止' : '停止'}：${title}`}
      onClick={() => (armed ? void stop() : setArmed(true))}
      onBlur={() => setArmed(false)}
      onPointerLeave={() => setArmed(false)}
    >
      {stopping ? '正在停止' : armed ? '确认停止' : '停止'}
    </Button>
  );
}

export function WorkBar({
  conversationId,
  work,
  titleOf,
  actions,
}: {
  readonly conversationId: string;
  /** 要列的（useLiveWork 核对过的） */
  readonly work: readonly WorkView[];
  /** 后台任务的标题：发起它的那次工具调用里写的说明，没有就用命令 */
  readonly titleOf: (item: WorkView) => string;
  /** 这里不能操作这段对话时不给：只看，不能停 */
  readonly actions: WorkActions | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<string>();
  const now = useClock(open && work.length > 0);
  if (work.length === 0) return null;
  return (
    <div className="kw-todo-bar kw-work-bar">
      <section className={css.root} aria-label="正在进行的工作">
        <div className={css.body}>
          <button type="button" className={css.header} aria-expanded={open} onClick={() => setOpen(!open)}>
            <span className={css.lead} aria-hidden>
              <StateDot state="ongoing" />
            </span>
            <span className={css.title}>{heading(work)}</span>
            <span className={css.progress} />
            <span className={css.chevron} aria-hidden>
              {open ? <IconChevronDownOutlineRegular /> : <IconChevronUpOutlineRegular />}
            </span>
          </button>
          {open ? (
            <ul className={`${css.list} kw-work-list`}>
              {work.map((item) => {
                const title = titleOf(item);
                const running = item.status === 'running';
                const last = item.steps[item.steps.length - 1];
                const expanded = detail === item.id;
                return (
                  <li key={item.id}>
                    <div className={css.item}>
                      <button
                        type="button"
                        className="kw-work-row"
                        aria-expanded={expanded}
                        onClick={() => setDetail(expanded ? undefined : item.id)}
                      >
                        <span className={css.glyph} role="img" aria-label={STATUS[item.status]}>
                          <StateDot state={DOT[item.status]} />
                        </span>
                        <span className={css.content}>{title}</span>
                        <span className="kw-work-now">
                          {running ? (last ? stepText(last) : '') : STATUS[item.status]}
                        </span>
                        <span className="kw-work-time">
                          {formatDuration((running ? now : (item.endedAt ?? now)) - (item.startedAt ?? now))}
                        </span>
                      </button>
                      {running && actions ? (
                        <StopButton title={title} onStop={() => actions.stop(conversationId, item.id)} />
                      ) : null}
                    </div>
                    {expanded ? (
                      <div className="kw-work-detail">
                        {item.kind === 'job' ? (
                          <JobOutput conversationId={conversationId} item={item} actions={actions} />
                        ) : item.steps.length > 0 ? (
                          item.steps.map((step, index) => <div key={index}>{stepText(step)}</div>)
                        ) : (
                          <div>还没有用到工具</div>
                        )}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </section>
    </div>
  );
}
