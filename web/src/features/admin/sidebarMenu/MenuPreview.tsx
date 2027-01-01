import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { ChevronRight, Sidebar, SidebarCollapseLeft } from '@openai/apps-sdk-ui/components/Icon';
import { Popover } from '@openai/apps-sdk-ui/components/Popover';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import { DEFAULT_MARK } from '../../../api/system';
import type { NavItem } from '../../../layout/nav';
import { NEW_CHAT_KEYS } from '../../../layout/shortcuts';
import { cx } from '../../../ui/cx';
import { shortcutText } from '../../../ui/platform';
import { BrandMark } from '../../brand/BrandMark';
import { useBrand } from '../../brand/queries';

function PreviewRow({
  item,
  compact,
  current = false,
}: {
  readonly item: NavItem;
  readonly compact: boolean;
  readonly current?: boolean;
}) {
  const content = (
    <div
      className={cx('kw-sidebar-link', current && 'is-active')}
      aria-label={compact ? item.label : undefined}
    >
      {item.icon}
      {!compact ? <span className="kw-sidebar-link-label">{item.label}</span> : null}
      {current && !compact ? (
        <small className="kw-secondary-text">{shortcutText(NEW_CHAT_KEYS)}</small>
      ) : null}
    </div>
  );
  return compact ? (
    <Tooltip content={item.label} side="right" compact>
      {content}
    </Tooltip>
  ) : (
    content
  );
}

export function MenuPreview({
  chat,
  main,
  more,
  trigger,
}: {
  readonly chat: NavItem;
  readonly main: readonly NavItem[];
  readonly more: readonly NavItem[];
  readonly trigger: NavItem;
}) {
  const [compact, setCompact] = useState(false);
  const brand = useBrand();
  const toggle = () => setCompact(!compact);
  const moreButton = (
    <Popover.Trigger>
      <button type="button" className="kw-sidebar-link" aria-label={trigger.label}>
        {trigger.icon}
        {!compact ? (
          <>
            <span className="kw-sidebar-link-label">{trigger.label}</span>
            <ChevronRight />
          </>
        ) : null}
      </button>
    </Popover.Trigger>
  );
  return (
    <aside className="kw-menu-setting-preview" aria-label="侧栏预览">
      <div className="kw-menu-preview-head">
        <h2 className="kw-menu-setting-head">侧栏预览</h2>
        <Button size="sm" color="secondary" variant="ghost" onClick={toggle}>
          {compact ? <Sidebar /> : <SidebarCollapseLeft />}
          {compact ? '展开侧栏' : '收起侧栏'}
        </Button>
      </div>
      <div className={cx('kw-menu-setting-preview-box kw-sidebar-more', compact && 'is-compact')}>
        <div className="kw-menu-preview-brand">
          {compact ? (
            <img src={brand.logoUrl ?? DEFAULT_MARK} alt={brand.name} width={20} height={20} />
          ) : (
            <>
              <BrandMark size={22} />
              <Button
                size="sm"
                color="secondary"
                variant="ghost"
                uniform
                aria-label="收起预览"
                onClick={toggle}
              >
                <Sidebar />
              </Button>
            </>
          )}
        </div>
        <PreviewRow item={chat} compact={compact} current />
        {main.map((item) => (
          <PreviewRow key={item.to} item={item} compact={compact} />
        ))}
        {more.length > 0 ? (
          <Popover>
            {compact ? (
              <Tooltip content={trigger.label} side="right" compact>
                {moreButton}
              </Tooltip>
            ) : (
              moreButton
            )}
            <Popover.Content width={200} minWidth={200} side="right" align="start">
              <div className="kw-sidebar-more" role="group" aria-label={`${trigger.label}菜单预览`}>
                {more.map((item) => (
                  <PreviewRow key={item.to} item={item} compact={false} />
                ))}
              </div>
            </Popover.Content>
          </Popover>
        ) : null}
      </div>
      <p className="kw-secondary-text">
        {more.length === 0
          ? `没有收起的菜单，「${trigger.label}」入口已隐藏。`
          : compact
            ? '悬停图标可查看菜单名称。'
            : `点击「${trigger.label}」预览收起的菜单。`}
      </p>
    </aside>
  );
}
