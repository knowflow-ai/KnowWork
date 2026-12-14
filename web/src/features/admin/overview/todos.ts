/**
 * 总览「需要处理」的内置待办：成员提交上来的技能与插件、最近 7 天运行失败和被点踩的轮次，加上扩展登记的
 * （插槽 admin.overview.todo，例如知识缺口）。数量为 0 的不列；每条都带直达处理那一页的链接。
 */
import { runsLink, type InsightCount, type Insights } from '../../../api/insights';
import { slotItems, type OverviewTodo } from '../../../slots/registry';
import { categoryLabel, number, reasonLabel, share } from '../insights/measures';
import { usePendingPlugins } from '../plugins/queries';
import { usePendingSubmissions } from '../skills/queries';

const noTodos = (): readonly OverviewTodo[] => [];

const breakdown = (items: readonly InsightCount[], label: (key: string) => string): string =>
  items.map((item) => `${label(item.key)} ${number(item.count)}`).join(' · ');

function quoted(names: readonly string[]): string {
  const shown = names
    .slice(0, 2)
    .map((name) => `「${name}」`)
    .join('');
  return names.length > 2 ? `${shown}等` : shown;
}

/** 失败、被点踩：和问答大盘「需要关注」同一套口径，链到运行记录里的那几轮 */
function runTodos(data: Insights | undefined): readonly OverviewTodo[] {
  if (!data) return [];
  const { totals } = data;
  const failedReasons = data.endReasons.filter((item) => item.status === 'failed');
  const ratio = share(totals.failed, totals.turns);
  const failedSub = [ratio ? `占全部提问的 ${ratio}` : '', breakdown(failedReasons, reasonLabel)]
    .filter(Boolean)
    .join('，');
  return [
    {
      key: 'failed',
      count: totals.failed,
      label: '轮运行失败',
      sub: failedSub,
      to: runsLink(data, { status: 'failed' }),
      go: '看运行记录',
    },
    {
      key: 'disliked',
      count: totals.disliked,
      label: '轮回答被点踩',
      sub: breakdown(data.dislikes, categoryLabel),
      to: runsLink(data, { signal: 'disliked' }),
      go: '看是哪几轮',
    },
  ];
}

export function useTodos(insights: Insights | undefined): readonly OverviewTodo[] {
  const skills = usePendingSubmissions();
  const plugins = usePendingPlugins();
  // 扩展登记的是钩子：登记表在启动时就定了，每次渲染调的个数和顺序都一样
  const extra = slotItems('admin.overview.todo').flatMap((source) => (source.useTodos ?? noTodos)());
  const submitted = skills.data ?? [];
  const all: readonly OverviewTodo[] = [
    {
      key: 'skills',
      count: submitted.length,
      label: '个技能等你审核',
      sub: `成员提交的${quoted(submitted.map((s) => s.name))}`,
      to: '/admin/skills?tab=pending',
      go: '去审核',
    },
    {
      key: 'plugins',
      count: plugins.data ?? 0,
      label: '个成员提交的插件等你处理',
      sub: '转成空间插件，或者退回',
      to: '/admin/plugins?tab=members',
      go: '去处理',
    },
    ...runTodos(insights),
    ...extra,
  ];
  return all.filter((item) => item.count > 0);
}
