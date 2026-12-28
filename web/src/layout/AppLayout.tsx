/**
 * 主布局：左侧栏 + 右侧白底内容区。收起或展开侧栏、新对话的快捷键照官方（网页 ⌥⌘B、⌥⌘N，桌面端 ⌘B、⌘N，shortcuts.ts）。
 * 左栏会话区自己的快捷键（搜索、重命名、归档、标已读或未读）在 features/sidebar 里。
 *
 * 窗口窄于 768px 时左栏是抽屉，照官方布局（dsh-client-ui-layout 0.4.0-rc.1 的 AppFrame）：
 * - 平时整列藏起来，页面左上角一个「打开侧栏」（官方 shell.leading 的打开按钮），内容区顶上留出它那一条；
 * - 打开时盖在页面上、底下一层遮罩，点遮罩、Esc、「收起侧栏」都关；开着时页面不可操作（inert）；
 * - 换了页面（点了入口或某段对话）就关，同官方选面板时收起抽屉；
 * - 抽屉开没开不记，也不改宽屏时的收起选择（stores/sidebar.ts）。
 */
import { useEffect } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { Sidebar as SidebarIcon } from '@openai/apps-sdk-ui/components/Icon';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import { PluginPagesHost } from '../features/plugin-pages/PluginPagesHost';
import { cx } from '../ui/cx';
import { NARROW_QUERY, useSidebar } from '../stores/sidebar';
import { isNewChatShortcut, isSidebarShortcut, SIDEBAR_SHORTCUT_TEXT } from './shortcuts';
import { Sidebar } from './Sidebar';

/** 跟着窗口宽度切换抽屉形态 */
function useNarrowViewport() {
  const setNarrow = useSidebar((s) => s.setNarrow);
  useEffect(() => {
    let query: MediaQueryList;
    try {
      query = window.matchMedia(NARROW_QUERY);
    } catch {
      return;
    }
    const sync = () => setNarrow(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [setNarrow]);
}

export function AppLayout() {
  const toggle = useSidebar((s) => s.toggle);
  const narrow = useSidebar((s) => s.narrow);
  const drawerOpen = useSidebar((s) => s.drawerOpen);
  const closeDrawer = useSidebar((s) => s.closeDrawer);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useNarrowViewport();
  useEffect(() => closeDrawer(), [pathname, closeDrawer]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isSidebarShortcut(event)) {
        event.preventDefault();
        toggle();
      } else if (isNewChatShortcut(event)) {
        event.preventDefault();
        void navigate('/chat');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle, navigate]);
  const open = narrow && drawerOpen;
  return (
    <div className={cx('kw-shell', narrow && 'is-drawer', open && 'is-drawer-open')}>
      {narrow ? (
        <div className="kw-drawer-mask" aria-hidden="true" onClick={open ? closeDrawer : undefined} />
      ) : null}
      <PluginPagesHost />
      <Sidebar />
      <main className="kw-main" inert={open}>
        <Outlet />
      </main>
      {narrow ? (
        <div className="kw-sidebar-opener" inert={open}>
          <Tooltip content={`打开侧栏（${SIDEBAR_SHORTCUT_TEXT}）`} compact>
            <button type="button" data-sidebar-opener aria-label="打开侧栏" onClick={toggle}>
              <SidebarIcon />
            </button>
          </Tooltip>
        </div>
      ) : null}
    </div>
  );
}
