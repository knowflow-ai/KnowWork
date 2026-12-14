/**
 * 长任务目标的进度（照 DSH 官方网页界面 dsh-client-ui-goal 的目标条带）：常驻在输入框上方，写目标、现在怎么样、
 * 自动接着做到第几轮。规则照官方：
 * - 只在进行中、已暂停、受阻时显示；已完成的不显示（官方：加载中、无目标、已完成、刚清除的一律不渲染）；
 * - 按钮顺序：编辑、清除、暂停或恢复。进行中且自动续跑开着给「暂停」，不知道开没开时「暂停」是灰的；
 *   进行中但续跑关着（待继续）、已暂停、受阻给「恢复」；
 * - 编辑在条带上原地改目标原文，多行的保留换行；
 * - 操作被拒绝的错误写在条带上。
 * 按钮执行的就是官方 /goal 命令（和在输入框里敲一样），结果随事件回来更新这里。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Flag } from '@openai/apps-sdk-ui/components/Icon';
import { Textarea } from '@openai/apps-sdk-ui/components/Textarea';
import { goalReasonText } from '../events/goalText';
import type { GoalView } from '../events/types';

// 用词照官方目标栏的中文词条（dsh-client-ui-goal）：进行中、待继续、已暂停、受阻
const STATUS: Readonly<Record<GoalView['phase'], string>> = {
  active: '进行中',
  paused: '已暂停',
  blocked: '受阻',
  complete: '已完成',
};

export function GoalPanel({
  goal,
  run,
}: {
  readonly goal: GoalView;
  /** 执行一行 /goal 命令；不给就只显示、没有按钮（例如这段对话在别的电脑上执行） */
  readonly run?: (line: string) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (goal.phase === 'complete') return null;
  const act = async (line: string): Promise<boolean> => {
    if (!run) return false;
    setPending(true);
    setError(null);
    try {
      await run(line);
      return true;
    } catch (failure) {
      // run（对话页的 runCommand）抛的错误已经翻成给人看的话（useConversation 的 rethrow），直接用
      setError(failure instanceof Error && failure.message ? failure.message : '没能改目标，请稍后重试');
      return false;
    } finally {
      setPending(false);
    }
  };
  const save = async () => {
    const objective = editing?.trim();
    if (!objective) return;
    if (await act(`/goal edit ${objective}`)) setEditing(null);
  };
  const button = (label: string, onClick: () => void, disabled = false) => (
    <Button color="secondary" variant="ghost" size="xs" disabled={pending || disabled} onClick={onClick}>
      {label}
    </Button>
  );
  const progress = goal.maxRounds > 0 ? `自动接着做了 ${goal.rounds} / ${goal.maxRounds} 轮` : null;
  // 进行中但自动续跑关着（宿主重启、对话重新打开过，官方先停下，要人确认才接着做）
  const stalled = goal.phase === 'active' && goal.armed === false;
  return (
    <section className="kw-goal" aria-label="长任务目标">
      <div className="kw-goal-head">
        <Flag aria-hidden />
        <span className="kw-goal-title">长任务目标</span>
        <span className={`kw-goal-status is-${goal.phase}`}>{stalled ? '待继续' : STATUS[goal.phase]}</span>
        {progress ? <span className="kw-goal-progress">{progress}</span> : null}
        {run && editing === null ? (
          <span className="kw-goal-actions">
            {button('编辑', () => setEditing(goal.objective))}
            {button('清除', () => void act('/goal clear'))}
            {goal.phase === 'active' && !stalled
              ? button('暂停', () => void act('/goal pause'), goal.armed === undefined)
              : button('恢复', () => void act('/goal resume'))}
          </span>
        ) : null}
      </div>
      {editing === null ? (
        <p className="kw-goal-objective">{goal.objective}</p>
      ) : (
        <div className="kw-goal-edit">
          <Textarea
            autoFocus
            rows={3}
            aria-label="目标"
            value={editing}
            onChange={(event) => setEditing(event.target.value)}
          />
          <span className="kw-goal-actions">
            {button('取消', () => setEditing(null))}
            <Button
              color="primary"
              size="xs"
              disabled={pending || !editing.trim()}
              onClick={() => void save()}
            >
              保存
            </Button>
          </span>
        </div>
      )}
      {goal.phase === 'blocked' && goal.blockedReason ? (
        <p className="kw-goal-reason">原因：{goalReasonText(goal.blockedReason)}</p>
      ) : null}
      {stalled ? (
        <p className="kw-goal-reason">对话重新打开过，自动接着做先停下了；点「恢复」接着做</p>
      ) : null}
      {error ? (
        <p className="kw-goal-reason" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
