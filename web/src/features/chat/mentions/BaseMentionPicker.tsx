/** 对话输入框的知识库组。临时选择只活在本次弹层内，确认后一次性交给输入框。 */
import { useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Checkbox } from '@openai/apps-sdk-ui/components/Checkbox';
import { ChevronDown, ChevronLeft, ChevronRight, Folder } from '@openai/apps-sdk-ui/components/Icon';
import type { Mention, MentionBase } from '../../../api/mentions';
import { KnowledgeBaseIcon } from '../../../ui/KnowledgeBaseIcon';
import { cx } from '../../../ui/cx';
import { MentionSearch } from './MentionSearch';
import { MENTION_MENU_ID, optionId } from './useMentionMenu';

const LIMIT = 30; // 与服务端每轮所有引用的总上限一致
type Row = { key: string; label: string; detail: string; ids: string[]; folder: boolean; depth: number };
type Props = {
  bases: readonly MentionBase[];
  current: readonly Mention[];
  query: string;
  onApply: (next: readonly Mention[]) => void;
  onBack: () => void;
  onCancel: () => void;
  onDismiss: () => void;
};

function choices(
  bases: readonly MentionBase[],
  search: string,
  expanded: ReadonlySet<string>,
  review: boolean,
) {
  // 同一目录的库在接口返回时不一定相邻，先按父目录归组，再顺序展开。
  const children = new Map<string, Row[]>([['', []]]);
  const folders = new Map<string, Row>();
  const flat = search || review;
  for (const base of bases) {
    const detail = [base.path.join('/'), base.description].filter(Boolean).join(' · ');
    if (search && ![base.name, detail].some((text) => text.toLowerCase().includes(search))) continue;
    let parent = '';
    if (!flat) {
      for (const [depth, label] of base.path.entries()) {
        const key = parent ? parent + '/' + label : label;
        let folder = folders.get(key);
        if (!folder) {
          folder = { key, label, detail: '', ids: [], folder: true, depth };
          folders.set(key, folder);
          children.get(parent)!.push(folder);
          children.set(key, []);
        }
        folder.ids.push(base.id);
        parent = key;
        if (!expanded.has(key)) break;
      }
      if (parent && !expanded.has(parent)) continue;
    }
    children.get(parent)!.push({
      key: base.id,
      label: base.name,
      detail,
      ids: [base.id],
      folder: false,
      depth: flat ? 0 : base.path.length,
    });
  }
  const rows: Row[] = [];
  function append(parent: string) {
    for (const row of children.get(parent)!) {
      rows.push(row);
      if (row.folder && expanded.has(row.key)) append(row.key);
    }
  }
  append('');
  return rows;
}

export function BaseMentionPicker({ bases, current, query, onApply, onBack, onCancel, onDismiss }: Props) {
  const list = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState(query);
  const [review, setReview] = useState(false);
  const [active, setActive] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(bases[0]?.path.map((_, i) => bases[0]!.path.slice(0, i + 1).join('/'))),
  );
  const offered = new Map(bases.map((b) => [b.id, b]));
  const prior = current.flatMap((m) =>
    m.type === 'knowledge_base' ? [m.id] : m.type === 'folder' ? (m.bases ?? []) : [],
  );
  const [draft, setDraft] = useState(() => new Set(prior));
  const [multi, setMulti] = useState(prior.length > 0);
  const [warning, setWarning] = useState('');
  const selected = new Set([...draft].filter((id) => offered.has(id)));
  const term = search.trim().toLowerCase();
  const rows = choices(review ? bases.filter((b) => selected.has(b.id)) : bases, term, expanded, review);
  const shown = [...new Set(rows.flatMap((r) => r.ids))];
  const all = shown.length > 0 && shown.every((id) => selected.has(id));
  const index = Math.max(0, Math.min(active, rows.length - 1));

  const move = (i: number) => {
    const next = Math.max(0, Math.min(i, rows.length - 1));
    setActive(next);
    list.current?.children[next]?.scrollIntoView?.({ block: 'nearest' });
  };
  const result = (ids: Set<string>) => {
    const remaining = new Set(ids);
    // 保留完整的既有目录引用。部分取消时才拆成具体的库，保留其他引用的顺序。
    const next = current.filter((m) => {
      if (m.type === 'knowledge_base') {
        if (!remaining.delete(m.id)) return false;
      } else if (m.type === 'folder') {
        if (!m.bases?.length || !m.bases.every((id) => remaining.has(id))) return false;
        m.bases.forEach((id) => remaining.delete(id));
      }
      return true;
    });
    for (const id of remaining) {
      const b = offered.get(id);
      if (b) next.push({ type: 'knowledge_base', id, name: b.name });
    }
    return next;
  };
  const fits = (next: readonly Mention[]) => {
    if (next.length > LIMIT) {
      setWarning('每轮最多引用 30 项，请减少选择');
      return false;
    }
    setWarning('');
    return true;
  };
  const toggle = (ids: string[]) => {
    const next = new Set(selected);
    if (ids.every((id) => next.has(id))) ids.forEach((id) => next.delete(id));
    else ids.forEach((id) => next.add(id));
    if (next.size > selected.size && !fits(result(next))) return;
    setWarning('');
    setDraft(next);
    setMulti(true);
    if (!next.size) setReview(false);
  };
  const apply = () => {
    const next = result(selected);
    if (fits(next)) onApply(next);
  };
  const choose = (row: Row) => {
    if (row.folder) {
      const next = new Set(expanded);
      if (next.has(row.key)) next.delete(row.key);
      else next.add(row.key);
      setExpanded(next);
    } else if (multi) toggle(row.ids);
    else {
      const next = result(new Set(row.ids));
      if (fits(next)) onApply(next);
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const row = rows[index];
    if (e.key === 'Escape') {
      e.preventDefault();
      if (multi) onCancel();
      else onBack();
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (selected.size || prior.length) apply();
      return;
    }
    if (!(e.target instanceof HTMLInputElement)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      move(index + (e.key === 'ArrowDown' ? 1 : -1));
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (row) choose(row);
    }
    if (e.key === ' ' && row && !search) {
      e.preventDefault();
      toggle(row.ids);
    }
  };
  return (
    <div
      className="kw-mention-menu kw-base-picker"
      data-mention-picker=""
      onKeyDown={onKey}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onDismiss();
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="kw-base-picker-head">
        <Button color="secondary" variant="ghost" size="sm" onClick={onBack} aria-label="返回点名菜单">
          <ChevronLeft />
          知识库
        </Button>
        <Button
          color="secondary"
          variant="ghost"
          size="sm"
          disabled={!shown.length}
          onClick={() => toggle(shown)}
        >
          {review ? '清空已选' : all ? '取消全选' : term ? '全选搜索结果' : '全选'}
        </Button>
      </div>
      <MentionSearch
        label="搜索知识库或目录"
        value={search}
        onBack={onBack}
        active={rows.length ? optionId(index) : undefined}
        onChange={(value) => {
          setSearch(value);
          setReview(false);
          setActive(0);
          setWarning('');
          list.current?.scrollTo?.(0, 0);
        }}
      />
      <div
        role="listbox"
        ref={list}
        className="kw-mention-list"
        id={MENTION_MENU_ID}
        aria-label="@ 点名"
        aria-multiselectable="true"
      >
        {rows.map((row, i) => {
          const count = row.ids.filter((id) => selected.has(id)).length;
          const checked = count === 0 ? false : count === row.ids.length ? true : 'indeterminate';
          const open = expanded.has(row.key);
          const label = (row.folder ? '目录 ' : '知识库 ') + row.label;
          return (
            <div
              key={(row.folder ? 'dir:' : 'kb:') + row.key}
              role="option"
              id={optionId(i)}
              aria-label={label}
              className={cx('kw-mention-row', index === i && 'is-active')}
              aria-selected={checked === true}
              style={{ paddingInlineStart: 8 + Math.min(5, row.depth) * 16 }}
              onMouseMove={() => setActive(i)}
              onClick={() => choose(row)}
            >
              <span className="kw-base-picker-box" onClick={(e) => e.stopPropagation()}>
                <Checkbox
                  aria-label={'勾选' + label}
                  checked={checked}
                  onCheckedChange={() => toggle(row.ids)}
                />
              </span>
              <span className="kw-mention-icon">{row.folder ? <Folder /> : <KnowledgeBaseIcon />}</span>
              <span className="kw-mention-text">
                <span className="kw-mention-name">{row.label}</span>
                <span className="kw-mention-detail">
                  {row.folder ? `${row.ids.length} 个知识库` : row.detail || '知识库'}
                </span>
              </span>
              {row.folder ? (
                open ? (
                  <ChevronDown className="kw-mention-arrow" />
                ) : (
                  <ChevronRight className="kw-mention-arrow" />
                )
              ) : null}
            </div>
          );
        })}
        {!rows.length ? <div className="kw-mention-empty">没有匹配的知识库</div> : null}
      </div>
      {warning ? (
        <div role="alert" className="kw-mention-empty">
          {warning}
        </div>
      ) : null}
      <div className="kw-base-picker-foot">
        <span role="status">已选 {selected.size} 个</span>
        {selected.size || review ? (
          <Button
            color="secondary"
            variant="ghost"
            size="sm"
            onClick={() => {
              setSearch('');
              setReview(!review);
              setActive(0);
            }}
          >
            {review ? '返回全部' : '查看'}
          </Button>
        ) : null}
        <span className="kw-composer-spacer" />
        <Button color="secondary" variant="ghost" size="sm" onClick={onCancel}>
          取消
        </Button>
        <Button color="primary" size="sm" onClick={apply} disabled={!selected.size && !prior.length}>
          {prior.length ? '确认修改' : '确认添加'}
        </Button>
      </div>
    </div>
  );
}
