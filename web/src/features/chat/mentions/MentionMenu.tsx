/**
 * @ 菜单：浮在输入框上方。分组标题写「类型 · 选了会怎样」，每一项左边是类型图标、下面一行小字写在哪里，
 * 让用户一眼分清是知识库、目录、文件、标签还是技能。进组后在弹层里搜索，返回时恢复正文焦点。
 */
import { ChevronLeft, ChevronRight, FileDocument, Folder } from '@openai/apps-sdk-ui/components/Icon';
import { cx } from '../../../ui/cx';
import { pointerMoved, useScrollIntoView } from './scrollActive';
import type { MouseEvent } from 'react';
import { groupMeta, kindOf, type MentionGroup } from './kinds';
import { MentionSearch } from './MentionSearch';
import {
  activeOption,
  MENTION_MENU_ID,
  optionId,
  type MentionMenu as Menu,
  type Row,
} from './useMentionMenu';

const keep = (event: { preventDefault(): void }) => event.preventDefault();

function RowView({ row, index, menu }: { readonly row: Row; readonly index: number; readonly menu: Menu }) {
  const selected = index === menu.active;
  const ref = useScrollIntoView<HTMLDivElement>(selected);
  const common = {
    ref,
    id: optionId(index),
    role: 'option' as const,
    'aria-selected': selected,
    className: cx('kw-mention-row', selected && 'is-active'),
    onMouseDown: keep,
    // 鼠标真的动了才改高亮：按键让列表滚到鼠标底下时不算（见 scrollActive.ts）
    onMouseMove: (event: MouseEvent) => {
      if (pointerMoved(event) && !selected) menu.setActive(index);
    },
    onClick: () => menu.choose(row),
  };
  const groupOf = (group: MentionGroup) => groupMeta(group, menu.options.extensions);
  if (row.kind === 'group') {
    const meta = groupOf(row.group);
    return (
      <div {...common}>
        <span className="kw-mention-icon">{meta.icon}</span>
        <span className="kw-mention-text">
          <span className="kw-mention-name">{meta.label}</span>
          <span className="kw-mention-detail">{meta.effect}</span>
        </span>
        {row.count !== undefined ? <span className="kw-mention-count">{row.count}</span> : null}
        <ChevronRight className="kw-mention-arrow" />
      </div>
    );
  }
  if (row.kind === 'more') {
    return (
      <div {...common}>
        <span className="kw-mention-more">查看全部 {row.total} 项</span>
        <ChevronRight className="kw-mention-arrow" />
      </div>
    );
  }
  if (row.kind === 'file') {
    // 工作文件夹里的一项：名字是最后一段，下面一行小字是它在哪个文件夹里
    const parts = row.file.path.split('/').filter(Boolean);
    const name = parts.at(-1) ?? row.file.path;
    const where = parts.slice(0, -1).join('/');
    const folder = row.file.kind === 'directory';
    return (
      <div {...common} aria-label={`${folder ? '文件夹' : '文件'} ${row.file.path}`}>
        <span className="kw-mention-icon">{folder ? <Folder /> : <FileDocument />}</span>
        <span className="kw-mention-text">
          <span className="kw-mention-name">{folder ? `${name}/` : name}</span>
          {where ? <span className="kw-mention-detail">{where}</span> : null}
        </span>
        <span className="kw-mention-kind">{folder ? '文件夹' : '文件'}</span>
      </div>
    );
  }
  const { mention, detail } = row.candidate;
  const kind = kindOf(mention, menu.options.extensions);
  return (
    <div {...common} aria-label={`${kind.label} ${mention.name}`}>
      <span className="kw-mention-icon">{kind.icon}</span>
      <span className="kw-mention-text">
        <span className="kw-mention-name">{mention.name}</span>
        {detail ? <span className="kw-mention-detail">{detail}</span> : null}
      </span>
      <span className="kw-mention-kind">{kind.label}</span>
    </div>
  );
}

/** 直接输入查找时，每组前面一行标题：类型 · 选了会怎样。 */
function header(row: Row, previous: Row | undefined, menu: Menu) {
  if (menu.group !== null || row.kind === 'group' || previous?.group === row.group) return null;
  const meta = groupMeta(row.group, menu.options.extensions);
  return (
    <div className="kw-mention-section" role="presentation" key={`h-${row.group}`}>
      {meta.label} · {meta.effect}
    </div>
  );
}

export function MentionMenu({
  menu,
  onReturn,
  title = '用 @ 点名这一问的范围 · 接着打字查找，→ 进入分组',
}: {
  readonly menu: Menu;
  readonly onReturn?: () => void;
  /** 菜单顶上那句（没进分组时）：不在对话里用时换成自己的说法 */
  readonly title?: string;
}) {
  if (!menu.open) return null;
  const current = menu.group ? groupMeta(menu.group, menu.options.extensions) : null;
  const back = () => {
    menu.leave();
    onReturn?.();
  };
  return (
    <div
      className="kw-mention-menu"
      data-mention-picker=""
      onMouseDown={keep}
      onBlur={(event) => {
        if (current && !event.currentTarget.contains(event.relatedTarget as Node | null)) menu.dismiss();
      }}
    >
      {current ? (
        <>
          <button type="button" className="kw-mention-back" onMouseDown={keep} onClick={back}>
            <ChevronLeft />
            <span className="kw-mention-name">{current.label}</span>
            <span className="kw-mention-detail">{current.effect}</span>
          </button>
          <MentionSearch
            label={menu.group === 'workspace' ? '搜索文件或路径' : '搜索' + current.label}
            value={menu.query}
            active={activeOption(menu)}
            onChange={menu.search}
            onBack={back}
            onKeyDown={(event) => {
              const key = event.key;
              if (key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                back();
              } else if (menu.onKey(event) || key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          />
        </>
      ) : (
        <div className="kw-mention-title">{title}</div>
      )}
      <div id={MENTION_MENU_ID} className="kw-mention-list" role="listbox" aria-label="@ 点名">
        {menu.rows.map((row, index) => [
          header(row, menu.rows[index - 1], menu),
          <RowView key={`${row.kind}-${row.group}-${index}`} row={row} index={index} menu={menu} />,
        ])}
        {menu.empty ? <div className="kw-mention-empty">{menu.empty}</div> : null}
        {menu.note ? <div className="kw-mention-empty">{menu.note}</div> : null}
        {menu.loading && menu.rows.length === 0 ? <div className="kw-mention-empty">正在查找…</div> : null}
      </div>
    </div>
  );
}
