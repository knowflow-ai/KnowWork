/** 空间菜单。固定入口也可改名，位置和显示条件由侧栏决定。 */
import { useState, type DragEvent } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import {
  CheckCircle,
  Clock,
  ComposeEditSquare,
  DotsHorizontal,
  Lock,
  Undo,
  Warning,
} from '@openai/apps-sdk-ui/components/Icon';
import { useQuery } from '@tanstack/react-query';
import { ApiError, readableError } from '../../../api/http';
import { getMenuSetting, type MenuPlace, type MenuSetting } from '../../../api/sidebarMenu';
import { appNav } from '../../../layout/appNav';
import { menuSettingKey } from '../../../layout/menuSetting';
import {
  arrangeMenu,
  completeMenu,
  FIXED_LABELS,
  fixedLabel,
  moveMenu,
  renameMenu,
} from '../../../layout/menu';
import type { NavItem } from '../../../layout/nav';
import { confirm } from '../../../ui/confirmStore';
import { cx } from '../../../ui/cx';
import { Empty } from '../../../ui/Empty';
import { Skeleton } from '../../../ui/Skeleton';
import { usePluginNav } from '../../plugin-pages/pluginNav';
import { usePluginPagesSync } from '../../plugin-pages/usePluginPagesSync';
import { AdminPage } from '../AdminPage';
import type { RowAction } from '../common';
import { MenuPreview } from './MenuPreview';
import { MenuRow } from './MenuRow';
import { useMenuAutosave } from './useMenuAutosave';

const TITLE = '侧栏菜单';
const DESCRIPTION = '为当前空间的成员设置菜单名称、顺序和显示位置。修改后自动保存。';
const PLACES = ['main', 'more', 'hidden'] as const;

type Move = (key: string, place: MenuPlace, before?: string) => void;

function actionsOf(
  items: readonly NavItem[],
  index: number,
  place: MenuPlace,
  move: Move,
  more: string,
): RowAction[] {
  const key = items[index]!.to;
  const labels = { main: '移到左栏', more: `移到「${more}」`, hidden: '不显示' };
  return [
    {
      key: 'up',
      label: '上移',
      disabled: index === 0,
      onClick: () => move(key, place, items[index - 1]?.to),
    },
    {
      key: 'down',
      label: '下移',
      disabled: index === items.length - 1,
      onClick: () => move(key, place, items[index + 2]?.to),
    },
    ...PLACES.filter((target) => target !== place).map((target) => ({
      key: target,
      label: labels[target],
      onClick: () => move(key, target),
    })),
  ];
}

function Editor({ saved }: { readonly saved: MenuSetting }) {
  const { setting, change, unsaved, error, retry } = useMenuAutosave(saved);
  const [dragged, setDragged] = useState<string>();
  const [over, setOver] = useState<{ place: MenuPlace; before?: string }>();
  usePluginPagesSync({ shelf: true });
  const pluginNav = usePluginNav();
  const items = [...appNav(), ...pluginNav];
  const original = new Map<string, string>(Object.entries(FIXED_LABELS));
  for (const item of items) original.set(item.to, item.label);
  const arranged = arrangeMenu(items, setting);
  const chat = { to: '@new-chat', label: fixedLabel(setting, '@new-chat'), icon: <ComposeEditSquare /> };
  const trigger = { to: '@more', label: fixedLabel(setting, '@more'), icon: <DotsHorizontal /> };
  const titles = { main: '左栏', more: trigger.label, hidden: '不显示' };
  const hints = {
    main: '拖动排序，点击名称可修改。锁定项仅可改名。',
    more: arranged.more.length ? `点击左栏的「${trigger.label}」后显示` : '移入菜单后，左栏才显示此入口',
    hidden: '在侧栏中隐藏',
  };
  const rename = (key: string, label?: string) => change(renameMenu(setting, items, key, label));
  const move: Move = (key, place, before) => {
    if (key === before) return;
    const order = completeMenu(items, setting);
    const next = moveMenu(order, key, place, before);
    if (next.some((entry, i) => entry.key !== order[i]?.key || entry.place !== order[i]?.place)) change(next);
  };
  const reset = async () => {
    if (
      await confirm({
        title: '恢复默认菜单？',
        description: '当前空间的菜单名称、顺序和显示位置都会恢复默认，包括「新对话」和「更多」的名称。',
        okText: '恢复默认',
      })
    )
      change(null);
  };
  const drag = (key?: string) => {
    setDragged(key);
    setOver(undefined);
  };
  // 上半行插在它前面，下半行插在下一项前面。两端的固定入口始终留在原位。
  const dragTarget = (place: MenuPlace, event: DragEvent) => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-menu-key]') : null;
    const list = arranged[place];
    if (!row || row.dataset.menuKey === trigger.to) return undefined;
    if (row.dataset.menuKey === chat.to) return list[0]?.to;
    const rect = row.getBoundingClientRect();
    if (event.clientY > rect.top + rect.height / 2) {
      const index = list.findIndex((item) => item.to === row.dataset.menuKey);
      return list[index + 1]?.to;
    }
    return row.dataset.menuKey;
  };
  return (
    <AdminPage
      className="kw-menu-page"
      title={TITLE}
      description={DESCRIPTION}
      actions={
        <div className="kw-admin-toolbar-right">
          <div role="status" className={cx('kw-menu-save', error && 'is-error')}>
            {error ? (
              <>
                <Warning />
                未保存，{error}
                <Button color="secondary" size="sm" variant="ghost" onClick={retry}>
                  重试
                </Button>
              </>
            ) : unsaved ? (
              <>
                <Clock />
                保存中…
              </>
            ) : (
              <>
                <CheckCircle />
                已自动保存
              </>
            )}
          </div>
          <Button
            color="secondary"
            variant="outline"
            size="md"
            disabled={setting === null}
            onClick={() => void reset()}
          >
            <Undo />
            恢复默认
          </Button>
        </div>
      }
    >
      <div className="kw-menu-setting">
        <div>
          {PLACES.map((place) => {
            const list = arranged[place];
            const rows = place === 'main' ? [chat, ...list, trigger] : list;
            return (
              <section
                key={place}
                aria-label={titles[place]}
                onDragOver={(event) => {
                  if (!dragged) return;
                  event.preventDefault();
                  setOver({ place, before: dragTarget(place, event) });
                }}
                onDrop={(event) => {
                  if (!dragged) return;
                  event.preventDefault();
                  move(dragged, place, dragTarget(place, event));
                  drag();
                }}
                onDragLeave={(event) => {
                  if (
                    !(event.relatedTarget instanceof Node) ||
                    !event.currentTarget.contains(event.relatedTarget)
                  )
                    setOver(undefined);
                }}
              >
                <h2 className="kw-menu-setting-head">
                  {titles[place]}
                  <small>{hints[place]}</small>
                </h2>
                {rows.length === 0 ? (
                  <p className={cx('kw-menu-setting-empty', over?.place === place && 'is-over')}>拖到这里</p>
                ) : (
                  <ul
                    className={cx(
                      'kw-menu-setting-list',
                      place !== 'main' && over?.place === place && !over.before && 'is-end',
                    )}
                  >
                    {rows.map((item, index) => {
                      const fixed = item === chat || item === trigger;
                      const before = item === trigger ? undefined : item.to;
                      return (
                        <MenuRow
                          key={item.to}
                          item={item}
                          original={original.get(item.to) ?? item.label}
                          rename={rename}
                          moves={
                            fixed
                              ? []
                              : actionsOf(
                                  list,
                                  place === 'main' ? index - 1 : index,
                                  place,
                                  move,
                                  trigger.label,
                                )
                          }
                          dragged={dragged}
                          onDrag={drag}
                          over={item !== chat && over?.place === place && over.before === before}
                        />
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
          <p className="kw-secondary-text kw-menu-setting-note">
            隐藏独立菜单后，成员仍可将插件固定到插件菜单下方。要限制成员使用某项功能，请前往「资源授权」。
          </p>
        </div>
        <MenuPreview chat={chat} main={arranged.main} more={arranged.more} trigger={trigger} />
      </div>
    </AdminPage>
  );
}

export default function SidebarMenuPage() {
  const key = menuSettingKey();
  const setting = useQuery({ queryKey: key, queryFn: getMenuSetting });
  if (setting.data !== undefined) return <Editor key={key[1]} saved={setting.data} />;
  let body = <Skeleton rows={6} />;
  if (setting.error instanceof ApiError && setting.error.status === 403) {
    body = <Empty area icon={<Lock />} title="没有权限" description="只有空间所有者和管理员能调整左栏菜单" />;
  } else if (setting.isError) {
    body = (
      <Empty
        area
        icon={<Warning />}
        title="没能加载设置"
        description={readableError(setting.error, '请稍后刷新重试')}
      />
    );
  }
  return (
    <AdminPage title={TITLE} description={DESCRIPTION}>
      {body}
    </AdminPage>
  );
}
