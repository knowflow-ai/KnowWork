/**
 * 侧栏底部账号按钮旁的站内通知（入口放账号按钮旁，同 DSH 官方账号通知的位置）：
 * 每条是「关于哪个对象的一句话」，点了跳到那一页；同一个对象没读的合并成一条，写上件数；顶上「全部标为已读」。有没读的时图标上一个小圆点，不写数字
 * （用户否过侧栏上的合计数：看不出是哪个库）。不弹窗、不响、不抢焦点；使用端只用灰度。
 * 看过就算读过（2026-12-10 用户反馈：看过了下次进来还分不出哪些是新的）：面板关上（含点了一条跳走）时，把这次显示过的
 * 没读的几条标成已读，看的这会儿新到的不跟着标；没读的标题前一个小圆点、加粗，读过的标题淡一些。
 */
import { useEffect, useRef, useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Bell } from '@openai/apps-sdk-ui/components/Icon';
import { Popover } from '@openai/apps-sdk-ui/components/Popover';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { readAllNotices, readNotices, type Notice } from '../api/notifications';
import { NOTICES, useNotices } from '../features/notifications/queries';
import { cx } from '../ui/cx';
import { formatDateTime } from '../utils/format';

export function Notifications() {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const client = useQueryClient();
  const notices = useNotices();
  const items = notices.data?.items ?? [];
  const unread = notices.data?.unread === true;
  const refresh = () => client.invalidateQueries({ queryKey: NOTICES });
  // 这次打开面板显示过的没读的几条：关上时一起标成已读
  const seen = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (open) seen.current = new Set([...seen.current, ...items.filter((i) => !i.read).map((i) => i.id)]);
  }, [open, items]);
  const toggle = (next: boolean) => {
    setOpen(next);
    if (next || seen.current.size === 0) return;
    const ids = [...seen.current];
    seen.current = new Set();
    void readNotices(ids).then(refresh, () => undefined);
  };
  const go = (item: Notice) => {
    toggle(false);
    if (item.link) navigate(item.link);
  };
  const readAll = () => void readAllNotices().then(refresh, () => undefined);
  return (
    <Popover open={open} onOpenChange={toggle}>
      <Popover.Trigger>
        <button
          type="button"
          className="kw-sidebar-link kw-notice-button"
          aria-label={unread ? '通知，有没读的' : '通知'}
        >
          <Bell />
          {unread ? <span className="kw-notice-dot" aria-hidden /> : null}
        </button>
      </Popover.Trigger>
      <Popover.Content width={320} side="top" align="start" autoFocus={false}>
        <div className="kw-notice-panel">
          <div className="kw-notice-head">
            <strong>通知</strong>
            {unread ? (
              <Button color="secondary" variant="ghost" size="sm" onClick={readAll}>
                全部标为已读
              </Button>
            ) : null}
          </div>
          {items.length === 0 ? (
            <p className="kw-secondary-text kw-notice-empty">
              {notices.isError ? '没能加载通知，请稍后再试' : '还没有通知'}
            </p>
          ) : (
            <ul className="kw-notice-list">
              {items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={cx('kw-notice-item', !item.read && 'is-unread')}
                    onClick={() => go(item)}
                  >
                    {/* 左边一列固定留给「没读」的小圆点，读过的空着：两种对得齐 */}
                    <span className="kw-notice-mark" aria-label={item.read ? undefined : '没读'} />
                    <span className="kw-notice-body">
                      <span className="kw-notice-title">{item.title}</span>
                      {item.body ? <span className="kw-secondary-text">{item.body}</span> : null}
                      <small className="kw-secondary-text">
                        {item.count > 1 ? `${item.count} 条 · ` : ''}
                        {formatDateTime(item.createdAt)}
                      </small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Popover.Content>
    </Popover>
  );
}
