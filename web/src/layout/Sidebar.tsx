/**
 * 使用端左侧浅灰侧栏：新对话、技能、插件、扩展注册的入口（app.nav，入口下面可以挂子项）、定时任务（建过任务才有）、
 * 会话区（照 DSH 官方，直接用官方组件，features/sidebar：区头的搜索与视图选项、置顶、分组或平铺、归档）；
 * 底部是用户菜单（管理员从这里进管理后台）。顶上一行右边是「收起侧栏」。
 *
 * 外壳的几何与行为照官方左栏外壳（dsh-client-ui-sidebar 0.2.3-alpha.4 的 SidebarRoot，入口结构是我们自己的、不换）：
 * - 收起成 56px 的窄栏（快捷键照官方：网页 ⌥⌘B、桌面端 ⌘B），只有图标，入口名字悬停时显示；窄栏顶上是产品图标，悬停变成
 *   「展开侧栏」。收起与否只记在本浏览器里；
 * - 「新对话」固定在上面，悬停或键盘聚焦时右边显示快捷键；其余入口和会话区共用一个滚动区，往下先把入口滚走、再滚
 *   会话列表（官方的滚动接力 scroll-handoff，直接用）；
 * - 指针不在栏里时滚动条淡出（官方 quietBars：按栏的方框算，菜单、悬浮卡片是传送出去的，不能按元素包含算）；
 * - 窗口窄于 768px 时是抽屉（AppLayout 管开关）：盖在页面上，焦点只在栏里，Esc 关（官方 useModalLayer）。
 */
import { Fragment, useRef, useState, type PointerEvent } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Bolt, ComposeEditSquare, Plugin, Sidebar as SidebarIcon } from '@openai/apps-sdk-ui/components/Icon';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import { createScrollHandoff } from '@deepseek-ai/dsh-client-ui-sidebar/src/client/scroll-handoff.ts';
import { DEFAULT_MARK } from '../api/system';
import { useModalLayer } from '../official/primitives';
import { cx } from '../ui/cx';
import { BrandMark } from '../features/brand/BrandMark';
import { useBrand, useBrandHead } from '../features/brand/queries';
import { slotItems } from '../slots/registry';
import { useSidebar } from '../stores/sidebar';
import { SchedulesEntry } from '../features/schedules/SchedulesEntry';
import { RecentSessions } from '../features/sidebar/RecentSessions';
import { NEW_CHAT_ARIA, NEW_CHAT_KEYS, SIDEBAR_SHORTCUT_TEXT } from './shortcuts';
import { Entry } from './SidebarEntry';
import { SidebarStatus } from './SidebarStatus';
import { UserMenu } from './UserMenu';
import './shell.css';

const NEW_CHAT_SHORTCUT = { keys: NEW_CHAT_KEYS, aria: NEW_CHAT_ARIA };

/** 顶上一行：展开时是品牌字样和「收起侧栏」；收起时是产品图标，悬停变成「展开侧栏」。 */
function Head({ collapsed, onToggle }: { readonly collapsed: boolean; readonly onToggle: () => void }) {
  const brand = useBrand();
  if (collapsed) {
    return (
      <Tooltip content={`展开侧栏（${SIDEBAR_SHORTCUT_TEXT}）`} side="right" compact>
        <button type="button" className="kw-sidebar-open" aria-label="展开侧栏" onClick={onToggle}>
          <img className="kw-sidebar-open-mark" src={brand.logoUrl ?? DEFAULT_MARK} alt="" />
          <SidebarIcon className="kw-sidebar-open-icon" />
          <SidebarStatus compact />
        </button>
      </Tooltip>
    );
  }
  return (
    <div className="kw-sidebar-brand">
      <BrandMark />
      <div className="kw-sidebar-tools">
        <Tooltip content={`收起侧栏（${SIDEBAR_SHORTCUT_TEXT}）`} compact>
          <Button
            color="secondary"
            variant="ghost"
            size="sm"
            uniform
            aria-label="收起侧栏"
            onClick={onToggle}
          >
            <SidebarIcon />
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}

/** 指针在不在栏的方框里（官方 SidebarRoot 的 trackPointer）：不在时滚动条淡出 */
function usePointerInside() {
  const [inside, setInside] = useState(false);
  const track = (event: PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setInside(
      event.clientX >= rect.left &&
        event.clientX < rect.right &&
        event.clientY >= rect.top &&
        event.clientY < rect.bottom,
    );
  };
  return {
    inside,
    handlers: { onPointerEnter: track, onPointerMove: track, onPointerLeave: () => setInside(false) },
  };
}

export function Sidebar() {
  useBrandHead();
  const narrow = useSidebar((s) => s.narrow);
  const drawerOpen = useSidebar((s) => s.drawerOpen);
  // 抽屉里总是展开的；宽屏时按用户的选择或页面的暂时收起
  const collapsed = useSidebar((s) => !s.narrow && (s.collapsed || s.folded));
  const toggle = useSidebar((s) => s.toggle);
  const closeDrawer = useSidebar((s) => s.closeDrawer);
  const nav = useRef<HTMLElement>(null);
  useModalLayer(nav, narrow && drawerOpen, closeDrawer);
  // 官方的滚动接力（一个视口的绑定 + 交给会话区的钩子），整个外壳一份
  const [{ bindViewportRef, useSectionScroller }] = useState(createScrollHandoff);
  const pointer = usePointerInside();
  return (
    <nav
      ref={nav}
      className={cx(
        'kw-sidebar',
        'kw-sidebar-app',
        collapsed && 'is-collapsed',
        !pointer.inside && 'is-quiet-bars',
      )}
      aria-label="主导航"
      {...(narrow
        ? { role: 'dialog', 'aria-modal': drawerOpen || undefined, tabIndex: -1, inert: !drawerOpen }
        : {})}
      {...pointer.handlers}
    >
      <Head collapsed={collapsed} onToggle={toggle} />
      <Entry
        to="/chat"
        end
        icon={<ComposeEditSquare />}
        label="新对话"
        collapsed={collapsed}
        shortcut={NEW_CHAT_SHORTCUT}
        // 抽屉打开时焦点先落在这里。官方落在「收起侧栏」上，但我们那个按钮带组件库的悬停提示，聚焦就弹出、
        // 第一下 Esc 被提示吃掉，抽屉要按两次才关
        modalAutofocus={narrow}
      />
      <div className="kw-sidebar-scroll-region">
        <div className="kw-sidebar-viewport" ref={bindViewportRef}>
          <div className="kw-sidebar-entries">
            <Entry to="/skills" icon={<Bolt />} label="技能" collapsed={collapsed} />
            {/* 插件和技能并列（原来在个人设置的「我的插件」），图标同管理后台的「插件」 */}
            <Entry to="/plugins" icon={<Plugin />} label="插件" collapsed={collapsed} />
            {slotItems('app.nav').map(({ to, end, icon, label, Sub }) => (
              <Fragment key={to}>
                <Entry to={to} end={end} icon={icon} label={label} collapsed={collapsed} />
                {Sub ? <Sub collapsed={collapsed} /> : null}
              </Fragment>
            ))}
            {/* 定时任务：建过任务的人才有这一项（features/schedules） */}
            <SchedulesEntry collapsed={collapsed} />
          </div>
          {/* 会话区：官方会话区（features/sidebar），收起时是它的窄栏图标（搜索、添加文件夹） */}
          <div className="kw-sidebar-sessions">
            <RecentSessions wide={!collapsed} useSectionScroller={useSectionScroller} />
          </div>
        </div>
        <span className="kw-sidebar-fade" aria-hidden="true" />
      </div>
      <UserMenu compact={collapsed} />
    </nav>
  );
}
