/**
 * 回答下方的说明：扩展工具在插槽 chat.tools 里登记了 notice 的，这一轮每次做完、没出错的调用各算一行
 * （例如「已记住：回答用表格」）。执行过程默认收起，这类用户要知道的副作用单独露出来。
 * 这一轮用到了带右侧界面的插件（调了它的工具）也各算一行「用到了「报销登记」」，页面上带「打开」（照 ChatGPT：
 * 用了哪个应用就在回答里给它的界面）；已经有一行说的是这个插件的（例如刚装好它）不再重复。
 */
import type { PluginWithUi } from '../../../api/pluginUis';
import { slotItems, type ToolNotice } from '../../../slots/registry';
import { panelOf, pluginTitle } from '../../plugin-ui/surface';
import type { StepView } from './types';

export interface AnswerNotice extends ToolNotice {
  readonly key: string;
}

/** 工具调用参数（JSON 文本）解析成对象；解析不了或不是对象时是空对象 */
export function argumentsOf(text: string): Readonly<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function answerNotices(
  steps: readonly StepView[],
  plugins: readonly PluginWithUi[] = [],
): readonly AnswerNotice[] {
  const tools = slotItems('chat.tools');
  const done = steps.filter((step) => step.kind === 'tool' && step.status === 'done');
  const each: AnswerNotice[] = done.flatMap((step) => {
    const notice = tools.find((tool) => tool.name === step.name)?.notice;
    if (!notice) return [];
    const found = notice({ arguments: argumentsOf(step.arguments), result: step.resultPreview ?? '' });
    return found ? [{ ...found, key: step.callId }] : [];
  });
  // 同一件事一轮里只说一次：说同一个插件的只留最后一行（最新的状态。创造模式里装好、真用一遍、改了再装，同一个插件的
  // 装插件会成功好几次，原来每次出一行「已装好」），没说插件的文字一模一样的也只留一行（技能改了再装同理）
  const same = (a: AnswerNotice, b: AnswerNotice) =>
    a.plugin !== undefined ? a.plugin === b.plugin : b.plugin === undefined && a.text === b.text;
  const noticed = each.filter((notice, index) => !each.slice(index + 1).some((later) => same(notice, later)));
  const named = new Set(noticed.map((notice) => notice.plugin));
  const used = plugins.flatMap((plugin) => {
    const panel = panelOf(plugin);
    if (!panel || named.has(plugin.id) || !done.some((step) => plugin.tools.includes(step.name))) return [];
    return [
      {
        key: `plugin:${plugin.id}`,
        text: `用到了「${pluginTitle(plugin, panel.title)}」`,
        plugin: plugin.id,
      },
    ];
  });
  return [...noticed, ...used];
}
