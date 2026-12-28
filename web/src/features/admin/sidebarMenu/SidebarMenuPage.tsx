/**
 * 组织与权限 → 侧栏菜单：空间管理员定使用端左栏显示哪些菜单、什么顺序，分「左栏 / 更多 / 不显示」三段。
 * 拖动排序、拖到另一段；不方便拖（手机、键盘）时用行尾菜单。右边是预览，点「保存」才对大家生效；「恢复默认」也要再点保存。
 * 不显示不是收权限：页面照常能打开，要限制谁能用去「资源授权」。
 */
import { useState, type DragEvent } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { ComposeEditSquare, DotsHorizontal, Lock, Menu, Warning } from '@openai/apps-sdk-ui/components/Icon';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, readableError } from '../../../api/http';
import { getMenuSetting, saveMenuSetting, type MenuPlace, type MenuSetting } from '../../../api/sidebarMenu';
import { appNav, menuSettingKey } from '../../../layout/appNav';
import { arrangeMenu, completeMenu, moveMenu } from '../../../layout/menu';
import type { NavItem } from '../../../layout/nav';
import { cx } from '../../../ui/cx';
import { Empty } from '../../../ui/Empty';
import { Skeleton } from '../../../ui/Skeleton';
import { toast } from '../../../ui/toastStore';
import { usePluginNav } from '../../plugin-pages/pluginNav';
import { usePluginPagesSync } from '../../plugin-pages/usePluginPagesSync';
import { AdminPage } from '../AdminPage';
import { RowActions, type RowAction } from '../common';

const TITLE = '侧栏菜单';
const DESCRIPTION = '这个空间的人在左栏看到哪些菜单、什么顺序。网页端、桌面端和手机一起生效。';

const SECTIONS: readonly { readonly place: MenuPlace; readonly title: string; readonly hint: string }[] = [
  { place: 'main', title: '左栏', hint: '直接显示' },
  { place: 'more', title: '更多', hint: '收在左栏的「更多」里' },
  { place: 'hidden', title: '不显示', hint: '左栏和「更多」里都没有' },
];
const MOVE_LABEL: Readonly<Record<MenuPlace, string>> = {
  main: '移到左栏',
  more: '移到「更多」',
  hidden: '不显示',
};

type Move = (key: string, place: MenuPlace, before?: string) => void;

function actionsOf(items: readonly NavItem[], index: number, place: MenuPlace, move: Move): RowAction[] {
  const key = items[index]!.to;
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
    ...SECTIONS.filter((section) => section.place !== place).map((section) => ({
      key: section.place,
      label: MOVE_LABEL[section.place],
      onClick: () => move(key, section.place),
    })),
  ];
}

function Section({
  section,
  items,
  dragged,
  onDrag,
  move,
}: {
  readonly section: (typeof SECTIONS)[number];
  readonly items: readonly NavItem[];
  readonly dragged: string | undefined;
  readonly onDrag: (key: string | undefined) => void;
  readonly move: Move;
}) {
  // 拖到哪了：某一行前面，或者空白处（这一段的最后）
  const [over, setOver] = useState<string>();
  const drop = (before?: string) => (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setOver(undefined);
    if (dragged) move(dragged, section.place, before);
    onDrag(undefined);
  };
  const hover = (key: string) => (event: DragEvent) => {
    if (!dragged) return; // 从别处拖来的文件、文字不收
    event.preventDefault();
    event.stopPropagation();
    setOver(key);
  };
  return (
    <section
      aria-label={section.title}
      onDragOver={hover('')}
      onDragLeave={() => setOver(undefined)}
      onDrop={drop()}
    >
      <h2 className="kw-menu-setting-head">
        {section.title}
        <small>{section.hint}</small>
      </h2>
      {items.length === 0 ? (
        <p className={cx('kw-menu-setting-empty', over !== undefined && 'is-over')}>拖到这里</p>
      ) : (
        <ul className="kw-menu-setting-list">
          {items.map((item, index) => (
            <li
              key={item.to}
              draggable
              className={cx(
                'kw-menu-setting-row',
                dragged === item.to && 'is-dragging',
                over === item.to && 'is-over',
              )}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', item.label); // 火狐不设数据就拖不起来
                onDrag(item.to);
              }}
              onDragEnd={() => onDrag(undefined)}
              onDragOver={hover(item.to)}
              onDrop={drop(item.to)}
            >
              <Menu className="kw-menu-setting-handle" aria-hidden />
              {item.icon}
              <span className="kw-menu-setting-name">
                {item.label}
                {item.note ? <small>{item.note}</small> : null}
              </span>
              <RowActions
                menu
                label={`${item.label}：移动`}
                actions={actionsOf(items, index, section.place, move)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** 预览：和左栏同一套样式，只看不能点 */
function Preview({ main, more }: { readonly main: readonly NavItem[]; readonly more: readonly NavItem[] }) {
  const rows = [
    { to: '/chat', label: '新对话', icon: <ComposeEditSquare /> },
    ...main,
    ...(more.length > 0 ? [{ to: 'more', label: '更多', icon: <DotsHorizontal /> }] : []),
  ];
  return (
    <aside className="kw-menu-setting-preview" aria-label="预览">
      <p className="kw-secondary-text">预览</p>
      <div className="kw-menu-setting-preview-box kw-sidebar-more">
        {rows.map((row, index) => (
          <div key={row.to} className={cx('kw-sidebar-link', index === 0 && 'is-active')}>
            {row.icon}
            <span className="kw-sidebar-link-label">{row.label}</span>
          </div>
        ))}
      </div>
    </aside>
  );
}

function Editor({ saved }: { readonly saved: MenuSetting }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<MenuSetting>(saved);
  const [dragged, setDragged] = useState<string>();
  usePluginPagesSync({ shelf: true });
  const pluginNav = usePluginNav();
  const items = [...appNav(), ...pluginNav];
  const arranged = arrangeMenu(items, draft);
  const move: Move = (key, place, before) =>
    setDraft((current) =>
      moveMenu(
        completeMenu(
          items.map((item) => item.to),
          current,
        ),
        key,
        place,
        before,
      ),
    );
  const save = useMutation({
    mutationFn: saveMenuSetting,
    onSuccess: (_, setting) => {
      client.setQueryData(menuSettingKey(), setting);
      toast.success('已保存，大家下次打开或刷新后就是这个样子');
    },
    onError: (error) => toast.error(readableError(error, '没能保存，请稍后重试')),
  });
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  return (
    <AdminPage
      title={TITLE}
      description={DESCRIPTION}
      actions={
        <div className="kw-admin-toolbar-right">
          <Button
            color="secondary"
            variant="outline"
            disabled={draft === null || save.isPending}
            onClick={() => setDraft(null)}
          >
            恢复默认
          </Button>
          <Button
            color="primary"
            disabled={!changed}
            loading={save.isPending}
            onClick={() => save.mutate(draft)}
          >
            保存
          </Button>
        </div>
      }
    >
      <div className="kw-menu-setting">
        <div>
          {SECTIONS.map((section) => (
            <Section
              key={section.place}
              section={section}
              items={arranged[section.place]}
              dragged={dragged}
              onDrag={setDragged}
              move={move}
            />
          ))}
          <p className="kw-secondary-text kw-menu-setting-note">
            不显示不影响权限：有地址的人照样能打开，对话里也照常能用。要限制谁能用，请到「资源授权」。
          </p>
        </div>
        <Preview main={arranged.main} more={arranged.more} />
      </div>
    </AdminPage>
  );
}

export default function SidebarMenuPage() {
  const setting = useQuery({ queryKey: menuSettingKey(), queryFn: getMenuSetting });
  if (setting.data !== undefined) return <Editor saved={setting.data} />;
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
