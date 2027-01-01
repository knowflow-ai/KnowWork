/** 个人入口默认先看已经安装的插件，市场和旧版链接仍可直达。 */
import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { readableError } from '../../api/http';
import { Empty } from '../../ui/Empty';
import { Skeleton } from '../../ui/Skeleton';
import { Tabs } from '../../ui/Tabs';
import { AdminPage } from '../admin/AdminPage';
import { CapabilityList } from '../capabilities/CapabilityList';
import { AddPluginMenu } from './AddPluginMenu';
import { MarketCard } from './MarketCard';
import { PluginCard } from './PluginCard';
import { matches, usePluginRows } from './rows';
import { pluginInstaller } from './installer';

/** 原来两个页签的地址 */
const OLD_TABS: Readonly<Record<string, string>> = { available: 'market', mine: 'installed' };

/** 自己从 npm 装的下载好了：让这台电脑马上装上，不等它自己定时对 */
function useInstallWhenFetched(fetching: number) {
  const before = useRef(fetching);
  useEffect(() => {
    if (fetching < before.current)
      void pluginInstaller()
        ?.sync()
        .catch(() => undefined);
    before.current = fetching;
  }, [fetching]);
}

export default function PluginsPage() {
  const [params, setParams] = useSearchParams();
  const { pending, error, rows, uploads, refresh } = usePluginRows();
  const device = pluginInstaller();
  const installer = uploads?.canInstall ? device : undefined;
  useInstallWhenFetched(rows.filter((row) => row.fetching).length);
  const wanted = params.get('tab') ?? '';
  const tab = (OLD_TABS[wanted] ?? wanted) === 'market' ? 'market' : 'installed';
  const open = (next: string) => setParams({ tab: next }, { replace: true });

  const body = (content: React.ReactNode) => {
    if (pending) return <Skeleton rows={4} />;
    if (error)
      return <p className="kw-secondary-text">{readableError(error, '插件没有加载出来，请稍后刷新')}</p>;
    return content;
  };
  const items = [
    {
      key: 'installed',
      label: '我的插件',
      children: body(
        <>
          {device && !installer ? (
            <p className="kw-secondary-text kw-cap-section-note">这个空间没有开放成员自己安装插件</p>
          ) : null}
          <CapabilityList
            items={rows.filter((row) => row.installed)}
            matches={matches}
            placeholder="搜索插件"
            empty={
              <Empty
                title="还没有安装插件"
                action={
                  <Button color="secondary" variant="outline" onClick={() => open('market')}>
                    去市场看看
                  </Button>
                }
              />
            }
          >
            {(row) => <PluginCard row={row} installer={installer} onChanged={refresh} />}
          </CapabilityList>
        </>,
      ),
    },
    {
      key: 'market',
      label: '插件市场',
      children: body(
        <CapabilityList
          items={rows.filter((row) => row.market)}
          matches={matches}
          placeholder="搜索插件"
          byCategory
          group={{ label: '已安装', ids: new Set(rows.filter((row) => row.installed).map((row) => row.id)) }}
          empty={<Empty title="市场里还没有插件" description="管理员上架以后会出现在这里" />}
        >
          {(row) => <MarketCard row={row} onChanged={refresh} />}
        </CapabilityList>,
      ),
    },
  ];
  return (
    <AdminPage
      title="插件"
      description="打开常用应用，或在对话中使用工具。"
      actions={
        installer && uploads ? (
          <AddPluginMenu installer={installer} npmAvailable={uploads.npmAvailable} onAdded={refresh} />
        ) : undefined
      }
    >
      <Tabs items={items} value={tab} onChange={open} />
    </AdminPage>
  );
}
