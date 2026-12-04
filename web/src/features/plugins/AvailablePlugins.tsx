/**
 * 插件页「可以用的」：空间提供的（预置、空间插件）和我的，分两组卡片；上面搜索和「全部 / 空间 / 我的」筛选。
 */
import { useState } from 'react';
import { SegmentedControl } from '@openai/apps-sdk-ui/components/SegmentedControl';
import { readableError } from '../../api/http';
import { CapabilityGrid, CapabilitySection } from '../../ui/CapabilityCard';
import { Empty } from '../../ui/Empty';
import { SearchInput } from '../../ui/SearchInput';
import { Skeleton } from '../../ui/Skeleton';
import { Toolbar } from '../admin/AdminPage';
import { PluginCard } from './PluginCard';
import { matches, usePluginRows, type PluginRow } from './rows';

type Scope = 'all' | 'space' | 'mine';

const SCOPES: readonly { readonly value: Scope; readonly label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'space', label: '空间' },
  { value: 'mine', label: '我的' },
];

export function AvailablePlugins() {
  const { pending, error, rows, refresh } = usePluginRows();
  const [keyword, setKeyword] = useState('');
  const [scope, setScope] = useState<Scope>('all');
  if (pending) return <Skeleton rows={4} />;
  if (error)
    return <p className="kw-secondary-text">{readableError(error, '插件没有加载出来，请稍后刷新')}</p>;
  const shown = rows.filter((row) => matches(row, keyword));
  const groups: readonly {
    readonly key: Scope;
    readonly title: string;
    readonly rows: readonly PluginRow[];
  }[] = [
    { key: 'space', title: '空间提供的', rows: shown.filter((row) => row.source !== 'personal') },
    { key: 'mine', title: '我的', rows: shown.filter((row) => row.source === 'personal') },
  ];
  const visible = groups.filter((group) => (scope === 'all' || scope === group.key) && group.rows.length > 0);
  return (
    <>
      <Toolbar
        left={
          <>
            <SearchInput placeholder="搜索插件" value={keyword} onChange={setKeyword} />
            <SegmentedControl<Scope> aria-label="看哪些" value={scope} onChange={setScope}>
              {SCOPES.map((item) => (
                <SegmentedControl.Option key={item.value} value={item.value}>
                  {item.label}
                </SegmentedControl.Option>
              ))}
            </SegmentedControl>
          </>
        }
      />
      {visible.length === 0 ? (
        <Empty
          title={rows.length === 0 ? '还没有能用的插件' : '没有找到匹配的插件'}
          description={
            rows.length === 0 ? '管理员还没有给这个空间启用插件；你也可以在「我的插件」里自己装。' : undefined
          }
        />
      ) : (
        visible.map((group) => (
          <CapabilitySection key={group.key} title={group.title} count={group.rows.length}>
            <CapabilityGrid>
              {group.rows.map((row) => (
                <PluginCard key={row.id} row={row} onChanged={refresh} />
              ))}
            </CapabilityGrid>
          </CapabilitySection>
        ))
      )}
    </>
  );
}
