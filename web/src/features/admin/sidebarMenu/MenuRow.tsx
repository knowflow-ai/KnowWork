import { useRef, useState, type ReactNode } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Check, Lock, Pencil, X } from '@openai/apps-sdk-ui/components/Icon';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import type { NavItem } from '../../../layout/nav';
import { cx } from '../../../ui/cx';
import { RowActions, type RowAction } from '../common';

function NameEditor({ label, finish }: { readonly label: string; readonly finish: (name?: string) => void }) {
  const [value, setValue] = useState(label);
  const done = useRef(false);
  const name = value.trim();
  const valid = name.length > 0 && Array.from(name).length <= 24 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name);
  const end = (apply: boolean) => {
    if (done.current) return;
    done.current = true;
    finish(apply && valid && name !== label ? name : undefined);
  };
  return (
    <div
      className="kw-menu-edit"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) end(true);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          end(false);
        }
      }}
    >
      <div className="kw-menu-input">
        <Input
          autoFocus
          size="md"
          aria-label="菜单名称"
          value={value}
          maxLength={24}
          invalid={!valid}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (valid) end(true);
          }}
        />
      </div>
      <small className="kw-menu-edit-tip">{valid ? '回车确认 · Esc 取消' : '请输入 1 至 24 个字'}</small>
      <Button
        color="primary"
        size="sm"
        uniform
        aria-label="确认修改"
        disabled={!valid}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => end(true)}
      >
        <Check />
      </Button>
      <Button
        color="secondary"
        variant="ghost"
        size="sm"
        uniform
        aria-label="取消修改"
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => end(false)}
      >
        <X />
      </Button>
    </div>
  );
}

interface Props {
  readonly item: NavItem;
  readonly original: string;
  readonly rename: (key: string, label?: string) => void;
  readonly moves: readonly RowAction[];
  readonly dragged: string | undefined;
  readonly onDrag: (key?: string) => void;
  readonly over: boolean;
}

function Handle({ fixed }: { readonly fixed: boolean }): ReactNode {
  if (fixed)
    return (
      <span className="kw-menu-setting-handle" title="位置固定，可重命名">
        <Lock aria-hidden />
      </span>
    );
  return (
    <svg className="kw-menu-setting-handle" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      {[3, 8, 13].map((y) => (
        <g key={y}>
          <circle cx="5.5" cy={y} r="1.25" />
          <circle cx="10.5" cy={y} r="1.25" />
        </g>
      ))}
    </svg>
  );
}

export function MenuRow({ item, original, rename, moves, dragged, onDrag, over }: Props) {
  const [editing, setEditing] = useState(false);
  const fixed = moves.length === 0;
  const renamed = item.label !== original;
  const start = () => setEditing(true);
  return (
    <li
      draggable={!fixed && !editing}
      className={cx('kw-menu-setting-row', dragged === item.to && 'is-dragging', over && 'is-over')}
      onDragStart={(event) => {
        if (fixed || editing) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', item.label);
        onDrag(item.to);
      }}
      onDragEnd={() => onDrag(undefined)}
      data-menu-key={item.to}
    >
      <Handle fixed={fixed} />
      {item.icon}
      {editing ? (
        <NameEditor
          label={item.label}
          finish={(name) => {
            setEditing(false);
            if (name) rename(item.to, name === original ? undefined : name);
          }}
        />
      ) : (
        <>
          <div className="kw-menu-setting-name">
            <button type="button" className="kw-ellipsis" title="点击重命名" onClick={start}>
              {item.label}
            </button>
            {renamed ? <small>原名「{original}」</small> : null}
            {item.note ? <small>{item.note}</small> : null}
          </div>
          <span className="kw-menu-pencil">
            <Button
              size="sm"
              color="secondary"
              variant="ghost"
              uniform
              aria-label={`重命名${item.label}`}
              onClick={start}
            >
              <Pencil />
            </Button>
          </span>
          <RowActions
            menu
            label={`${item.label}：操作`}
            actions={[
              { key: 'rename', label: '重命名', onClick: start },
              ...(renamed ? [{ key: 'restore', label: '恢复原名', onClick: () => rename(item.to) }] : []),
              ...moves,
            ]}
          />
        </>
      )}
    </li>
  );
}
