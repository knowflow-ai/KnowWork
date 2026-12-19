/**
 * 输入框上方的待办条：这段对话当前的计划（智能体用官方 todo_write 写的最新整表），一行「任务 · n 进行中 · m 待处理」，点开
 * 看每一项。直接用官方的待办面板 TodoPanel（@deepseek-ai/dsh-client-ui-conversation 0.2.3-alpha.4 的
 * client/skeleton/TodoPanel.tsx：官方会话当前的待办不为空就一直显示，在排队栏前面），文案用官方会话包的中文词典。
 * 对话过程里只留一行「更新任务清单」（官方的 todo.rowTitle，events/stepLabels.ts）。
 */
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts';
import { TodoPanel } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/TodoPanel.tsx';
import { translator } from '../../../official/locale';
import type { TodoView } from '../events/types';

const t = translator(zh);

export function TodoBar({ todos }: { readonly todos: readonly TodoView[] }) {
  // 没有计划时什么都不画（官方面板自己也不画），外层只管和下面隔开
  if (todos.length === 0) return null;
  return (
    <div className="kw-todo-bar">
      <TodoPanel todos={todos} t={t as never} />
    </div>
  );
}
