/**
 * 管理后台「插件」「技能」的列表本身：工具栏（搜索、按状态筛）和表格。来源、分类、版本、给所有人固定了没有是名字的附注，不各占一列；点名字看详情，
 * 操作列只露出上架或下架，其余收进「…」。
 */
import { useState, type ReactNode } from 'react';
import { FilterSelect } from '../../ui/FilterSelect';
import { SearchInput } from '../../ui/SearchInput';
import { StatusDot } from '../../ui/StatusDot';
import { Table, type Column } from '../../ui/Table';
import type { IdentityHue } from '../../ui/identity';
import { Toolbar } from '../admin/AdminPage';
import { RowActions, type RowAction } from '../admin/common';
import { CapabilityCell } from './CapabilityCell';
import type { Mode } from './modeActions';

/** 列表里的一行：各种来源的字段不同，由调用方归成一样的 */
export interface Entry {
  readonly id: string;
  readonly name: string;
  /** 内部名（插件的包名、技能名）：列表上不显示，搜得到 */
  readonly packageName: string;
  /** 图标块里的图形和颜色：不给就是名字的第一个字、按名字取色 */
  readonly mark?: ReactNode;
  readonly hue?: IdentityHue;
  readonly version?: string;
  readonly description: string;
  readonly note?: ReactNode;
  readonly source: string;
  /** 扩展登记的类型（例如带结构化定义的技能） */
  readonly kind?: string;
  /** 市场里按它筛；没填为空 */
  readonly category: string;
  /** 适用于哪里；都不分的（技能）不给，就没有这一列 */
  readonly targets?: string;
  readonly users: string;
  readonly mode: Mode;
  /** 状态怎么写：不给就是已上架、未上架（系统级插件是已启用、已停用） */
  readonly status?: string;
  /** 给所有人固定到侧栏 */
  readonly pinned?: boolean;
  /** 打开详情（点名字） */
  readonly onOpen: () => void;
  /** 直接露出来的动作：上架、下架，或发布新版本 */
  readonly main: RowAction;
  /** 收进行尾「…」的 */
  readonly more: readonly RowAction[];
}

type Shelf = 'on' | 'off';
const SHELVES: readonly { readonly value: Shelf; readonly label: string }[] = [
  { value: 'on', label: '已上架' },
  { value: 'off', label: '未上架' },
];
const shelfOf = (entry: Entry): Shelf => (entry.mode === 'off' ? 'off' : 'on');

const columnsOf = (noun: string, withTargets: boolean): readonly Column<Entry>[] => [
  {
    key: 'name',
    title: noun,
    render: (p) => (
      <CapabilityCell
        title={p.name}
        mark={p.mark}
        hue={p.hue}
        facts={[p.source, p.kind, p.category, p.version, p.pinned ? '已固定' : undefined]}
        description={p.description}
        note={p.note}
        onOpen={p.onOpen}
      />
    ),
  },
  {
    key: 'mode',
    title: '状态',
    width: 170,
    render: (p) => (
      <span className="kw-labeled">
        <StatusDot tone={p.mode === 'off' ? 'default' : 'success'}>
          {p.status ?? (p.mode === 'off' ? '未上架' : '已上架')}
        </StatusDot>
        {p.mode === 'on' && !p.status ? <span className="kw-secondary-text">默认安装</span> : null}
      </span>
    ),
  },
  { key: 'users', title: '给谁用', width: 110, render: (p) => p.users },
  ...(withTargets ? [{ key: 'targets', title: '适用于', width: 140, render: (p: Entry) => p.targets }] : []),
  {
    key: 'actions',
    title: '操作',
    width: 120,
    render: (p) => (
      <span className="inline-flex items-center gap-2">
        <RowActions actions={[p.main]} />
        <RowActions menu actions={p.more} label={`「${p.name}」的更多操作`} />
      </span>
    ),
  },
];

export function EntryList({
  noun,
  entries,
  loading,
  actions,
  empty,
}: {
  /** 列的是什么：插件、技能 */
  readonly noun: string;
  readonly entries: readonly Entry[];
  readonly loading: boolean;
  /** 工具栏右边的按钮 */
  readonly actions: ReactNode;
  /** 一个都没有时说的话 */
  readonly empty: string;
}) {
  const [keyword, setKeyword] = useState('');
  const [shelf, setShelf] = useState<Shelf>();
  const wanted = keyword.trim().toLowerCase();
  const rows = entries.filter(
    (entry) =>
      (!shelf || shelfOf(entry) === shelf) &&
      `${entry.name} ${entry.packageName} ${entry.description} ${entry.category}`
        .toLowerCase()
        .includes(wanted),
  );
  return (
    <>
      <Toolbar
        left={
          <>
            <SearchInput placeholder={`搜索${noun}`} value={keyword} onChange={setKeyword} />
            <FilterSelect<Shelf>
              label="状态"
              clearable
              width={120}
              options={SHELVES}
              value={shelf}
              onChange={setShelf}
            />
          </>
        }
        right={actions}
      />
      <Table<Entry>
        rowKey={(p) => p.id}
        columns={columnsOf(
          noun,
          entries.some((entry) => entry.targets !== undefined),
        )}
        rows={rows}
        minWidth={900}
        loading={loading}
        empty={entries.length > 0 ? `没有找到匹配的${noun}` : empty}
      />
    </>
  );
}
