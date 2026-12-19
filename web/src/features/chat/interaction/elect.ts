/**
 * 谁接管输入框：照官方会话层的选出规则（@deepseek-ai/dsh-client-ui-session 0.2.3-alpha.4 src/client/index.ts 的
 * publishPendingInteractions）——这段对话所有等用户回应的「待交互」里取优先级最高的，同级时后来的接管（>= 覆盖）。
 * 优先级照各官方包登记时给的：计划审阅 2、提问 1、审批 0（dsh-client-ui-user-questions、dsh-client-ui-approval 的 apply）。
 */

export const PRECEDENCE = { approval: 0, question: 1, 'plan-review': 2 } as const;

export interface PendingEntry {
  readonly precedence: number;
}

/** entries 按出现先后排；没有待交互时是 undefined */
export function electPending<T extends PendingEntry>(entries: readonly T[]): T | undefined {
  return entries.reduce<T | undefined>(
    (chosen, entry) => (chosen === undefined || entry.precedence >= chosen.precedence ? entry : chosen),
    undefined,
  );
}
