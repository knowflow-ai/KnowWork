/**
 * 管理后台「插件」「技能」的列表本身：工具栏（搜索、按状态筛）和表格。来源、分类、版本、给所有人固定了没有是名字的附注，不各占一列；点名字看详情，
 * 空间内的操作统一放进「管理」，系统插件直接配置。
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
  /** 插件列表分别展示两端状态，系统级配置不分端。 */
  readonly platforms?: { readonly web: string; readonly desktop: string; readonly system?: boolean };
  readonly users: string;
  readonly mode: Mode;
  /** 给所有人固定到侧栏 */
  readonly pinned?: boolean;
  /** 打开详情（点名字） */
  readonly onOpen: () => void;
  /** 管理菜单第一项，或系统插件的直接操作 */
  readonly main: RowAction;
  /** 其余管理操作 */
  readonly more: readonly RowAction[];
}

const DISTRIBUTION: Record<Mode, string> = { off: '未上架', on: '默认安装', optional: '按需安装' };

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
    title: '分发方式',
    width: 110,
    render: (p) => (p.platforms?.system ? '系统内置' : DISTRIBUTION[p.mode]),
  },
  { key: 'users', title: '使用范围', width: 110, render: (p) => p.users },
  ...(withTargets
    ? (['web', 'desktop'] as const).map((key) => ({
        key,
        title: key === 'web' ? '网页端' : '桌面端',
        width: 105,
        render: (p: Entry) => {
          const value = p.platforms?.[key];
          if (!value || value === '—') return '—';
          return <StatusDot tone={value === '可用' ? 'success' : 'default'}>{value}</StatusDot>;
        },
      }))
    : []),
  {
    key: 'actions',
    title: '操作',
    width: 120,
    render: (p) =>
      !p.platforms?.system ? (
        <RowActions menu menuText="管理" label={`管理「${p.name}」`} actions={[p.main, ...p.more]} />
      ) : (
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
      (!shelf || (!entry.platforms?.system && shelfOf(entry) === shelf)) &&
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
          entries.some((entry) => entry.platforms !== undefined),
        )}
        rows={rows}
        minWidth={900}
        loading={loading}
        empty={entries.length > 0 ? `没有找到匹配的${noun}` : empty}
      />
    </>
  );
}
