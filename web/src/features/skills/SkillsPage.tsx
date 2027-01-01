/** 默认进入我的技能，保留旧版页签链接以及扩展提供的分组和草稿。 */
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { readableError } from '../../api/http';
import { slotItems } from '../../slots/registry';
import { Empty } from '../../ui/Empty';
import { Skeleton } from '../../ui/Skeleton';
import { Tabs } from '../../ui/Tabs';
import { AdminPage } from '../admin/AdminPage';
import { CapabilityList } from '../capabilities/CapabilityList';
import { AddSkillMenu } from './AddSkillMenu';
import { useItemActions } from './itemActions';
import { MarketSkillCard } from './MarketSkillCard';
import { MySkillCard } from './MySkillCard';
import { matches, useSkillRows, type SkillRow } from './rows';

/** 原来两个页签的地址 */
const OLD_TABS: Readonly<Record<string, string>> = { available: 'market', mine: 'installed' };

function InstalledSkills({
  rows,
  onMarket,
}: {
  readonly rows: readonly SkillRow[];
  readonly onMarket: () => void;
}) {
  // 只认第一个登记的；登记的个数在启动时就定了，钩子的先后不变
  const [group] = slotItems('skills.mine.group').map((item) => item.useGroup());
  const { actionsOf, dialogs } = useItemActions('skills.item.actions');
  return (
    <>
      <CapabilityList
        items={rows}
        matches={matches}
        placeholder="搜索技能"
        group={group}
        extra={(keyword) =>
          slotItems('skills.mine.extra').map(({ Component }, index) => (
            <Component key={index} keyword={keyword} />
          ))
        }
        empty={
          <Empty
            title="还没有安装技能"
            action={
              <Button color="secondary" variant="outline" onClick={onMarket}>
                去市场看看
              </Button>
            }
          />
        }
      >
        {(row) =>
          row.own ? (
            <MySkillCard
              row={row}
              skill={row.own}
              marks={group?.marks?.(row.own.id) ?? []}
              extra={actionsOf(row.own)}
            />
          ) : row.market ? (
            <MarketSkillCard row={row} skill={row.market} removable />
          ) : null
        }
      </CapabilityList>
      {dialogs}
    </>
  );
}

export default function SkillsPage() {
  const [params, setParams] = useSearchParams();
  const { pending, error, market, installed } = useSkillRows();
  const wanted = params.get('tab') ?? '';
  const tab = (OLD_TABS[wanted] ?? wanted) === 'market' ? 'market' : 'installed';
  const open = (next: string) => setParams({ tab: next }, { replace: true });
  const body = (content: ReactNode) => {
    if (pending) return <Skeleton rows={4} />;
    if (error)
      return <p className="kw-secondary-text">{readableError(error, '技能没有加载出来，请稍后刷新')}</p>;
    return content;
  };
  const items = [
    {
      key: 'installed',
      label: '我的技能',
      children: body(<InstalledSkills rows={installed} onMarket={() => open('market')} />),
    },
    {
      key: 'market',
      label: '技能市场',
      children: body(
        <CapabilityList
          items={market}
          matches={matches}
          placeholder="搜索技能"
          byCategory
          group={{
            label: '已安装',
            ids: new Set(market.filter((row) => row.market?.installed).map((row) => row.id)),
          }}
          empty={<Empty title="市场里还没有技能" description="管理员上架以后会出现在这里" />}
        >
          {(row) => (row.market ? <MarketSkillCard row={row} skill={row.market} /> : null)}
        </CapabilityList>,
      ),
    },
  ];
  return (
    <AdminPage
      title="技能"
      description="点击「使用」开始对话，也可以在输入框中输入 / 选择技能。"
      actions={<AddSkillMenu onAdded={() => open('installed')} />}
    >
      <Tabs items={items} value={tab} onChange={open} />
    </AdminPage>
  );
}
