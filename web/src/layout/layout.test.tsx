import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../test/user';
import { jsonResponse, ME, renderWithApp, routeFetch, type RecordedCall } from '../test/render';
import { AdminLayout } from './AdminLayout';
import { AppLayout } from './AppLayout';
import { useReplyLanguage } from '../stores/replyLanguage';
import { NARROW_QUERY, useSidebar } from '../stores/sidebar';
import { useWorkspaceStore } from '../stores/workspace';

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  useReplyLanguage.setState({ language: 'zh' });
  useSidebar.setState({ collapsed: false, folded: false, narrow: false, drawerOpen: false });
});

const IDLE = {
  running: false,
  waiting: null,
  unread: false,
  failed: false,
  pinnedAt: null,
  archivedAt: null,
} as const;
const page1 = {
  items: [
    { id: 'c1', title: '季度总结', source: '', preset: '', createdAt: null, updatedAt: null, ...IDLE },
    { id: 'c2', title: '', source: '', preset: '', createdAt: null, updatedAt: null, ...IDLE },
  ],
  next: '2026-10-18T00:00:00+00:00',
};
const page2 = {
  items: [
    { id: 'c2', title: '', source: '', preset: '', createdAt: null, updatedAt: null, ...IDLE },
    { id: 'c3', title: '旧会话', source: '', preset: '', createdAt: null, updatedAt: null, ...IDLE },
    // 企业微信机器人私聊来的（认人，会话记在本人名下）：标题后面标平台
    {
      id: 'c4',
      title: '我的报销额度',
      source: 'wecom',
      preset: '',
      createdAt: null,
      updatedAt: null,
      ...IDLE,
    },
    // 带会话预设的（扩展登记了名字的，例如创造模式）：标题后面标预设的名字
    {
      id: 'c5',
      title: '做个报销登记',
      source: '',
      preset: 'kw-layout-mode',
      createdAt: null,
      updatedAt: null,
      ...IDLE,
    },
  ],
  next: null,
};

function api(admin: boolean, extra = {}) {
  return routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    'GET /api/workspaces/default/me/check': jsonResponse({ allowed: admin }),
    'GET /api/workspaces/default/conversations': (call) =>
      // 带 preset 的是侧栏置顶的个人助理对话：默认没有
      call.query.get('preset')
        ? jsonResponse({ items: [], next: null })
        : jsonResponse(call.query.get('before') ? page2 : page1),
    'POST /api/auth/logout': new Response(null, { status: 204 }),
    ...extra,
  });
}

describe('AppLayout 与侧栏', () => {
  it('空间改名后展开与收起使用同一显示名，入口地址不变', async () => {
    api(false, {
      'GET /api/workspaces/default/menu': jsonResponse({
        items: [
          { key: '@new-chat', place: 'main', label: '开始会话' },
          { key: '@more', place: 'main', label: '应用' },
          { key: '/plugins', place: 'more', label: '扩展管理' },
          { key: '/skills', place: 'main', label: '工具箱' },
        ],
      }),
    });
    renderWithApp(<AppLayout />);
    expect(await screen.findByRole('link', { name: '开始会话' })).toHaveAttribute('href', '/chat');
    expect(screen.getByRole('link', { name: '工具箱' })).toHaveAttribute('href', '/skills');
    act(() => useSidebar.setState({ collapsed: true }));
    expect(screen.getByRole('link', { name: '开始会话' })).toHaveAttribute('aria-label', '开始会话');
    await userEvent.click(screen.getByRole('button', { name: '应用' }));
    expect(await screen.findByRole('link', { name: '扩展管理' })).toHaveAttribute('href', '/plugins');
  });

  it('站内通知：账号按钮旁一个铃铛，有没读的带小圆点；点一条跳过去并标已读，可以全部标为已读', async () => {
    let items = [
      {
        id: 'ntf_1',
        kind: 'suggestions.weekly',
        title: '差旅与报销：这周新出 3 条建议',
        body: '有人说答错了 1 次',
        link: '/library/kb_1?tab=improve',
        created_at: '2026-12-14T01:00:00Z',
        read: false,
        count: 3,
      },
      {
        id: 'ntf_2',
        kind: 'suggestions.weekly',
        title: '星辰商贸销售：这周解决了 2 条',
        body: '',
        link: '/metrics',
        created_at: '2026-12-07T01:00:00Z',
        read: true,
      },
    ];
    const calls = api(false, {
      'GET /api/workspaces/default/me/notifications': () =>
        jsonResponse({ items, unread: items.some((item) => !item.read) }),
      'POST /api/workspaces/default/me/notifications/read': (call: RecordedCall) => {
        const ids = (call.body as { ids?: string[] } | undefined)?.ids;
        items = items.map((item) => (!ids || ids.includes(item.id) ? { ...item, read: true } : item));
        return new Response(null, { status: 204 });
      },
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    const bell = await screen.findByRole('button', { name: '通知，有没读的' });
    await userEvent.click(bell);
    expect(await screen.findByText('有人说答错了 1 次')).toBeInTheDocument();
    expect(screen.getByText(/^3 条 · /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '全部标为已读' })).toBeInTheDocument();
    expect(screen.getAllByLabelText('没读')).toHaveLength(1); // 没读的一条前面有小圆点
    await userEvent.click(screen.getByRole('button', { name: /差旅与报销：这周新出 3 条建议/ }));
    await waitFor(() =>
      expect(calls.find('POST', '/api/workspaces/default/me/notifications/read')[0]?.body).toEqual({
        ids: ['ntf_1'],
      }),
    );
    expect(await screen.findByRole('button', { name: '通知' })).toBeInTheDocument();
    expect(screen.queryByText('有人说答错了 1 次')).toBeNull();
  });

  it('站内通知：看过就算读过，面板关上时把看过的没读的标掉，下次打开分得出哪些是新的', async () => {
    let items = [
      {
        id: 'ntf_3',
        kind: 'suggestions.new',
        title: '差旅与报销：有新的待处理建议',
        body: '',
        link: '/library?gaps=kb_1',
        created_at: '2026-12-10T01:00:00Z',
        read: false,
        count: 1,
      },
    ];
    const calls = api(false, {
      'GET /api/workspaces/default/me/notifications': () =>
        jsonResponse({ items, unread: items.some((item) => !item.read) }),
      'POST /api/workspaces/default/me/notifications/read': (call: RecordedCall) => {
        const ids = (call.body as { ids: string[] }).ids;
        items = items.map((item) => (ids.includes(item.id) ? { ...item, read: true } : item));
        return new Response(null, { status: 204 });
      },
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await userEvent.click(await screen.findByRole('button', { name: '通知，有没读的' }));
    expect(await screen.findByLabelText('没读')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}'); // 看完关上，没点哪一条
    await waitFor(() =>
      expect(calls.find('POST', '/api/workspaces/default/me/notifications/read')[0]?.body).toEqual({
        ids: ['ntf_3'],
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: '通知' }));
    expect(await screen.findByText('差旅与报销：有新的待处理建议')).toBeInTheDocument();
    expect(screen.queryByLabelText('没读')).toBeNull();
  });

  it('站内通知：没有时是一个灰色铃铛，点开写「还没有通知」', async () => {
    api(false, {
      'GET /api/workspaces/default/me/notifications': jsonResponse({ items: [], unread: false }),
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await userEvent.click(await screen.findByRole('button', { name: '通知' }));
    expect(await screen.findByText('还没有通知')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '全部标为已读' })).toBeNull();
  });

  it('侧栏可以收起成只有图标的窄栏（照 ChatGPT）：入口名字放进悬停提示，会话行不显示；记在本浏览器里；快捷键也能切换', async () => {
    api(false);
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    expect(await screen.findByRole('treeitem', { name: /季度总结/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '收起侧栏' }));
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(nav).toHaveClass('is-collapsed');
    expect(within(nav).getByRole('link', { name: '新对话' })).toHaveAttribute('href', '/chat');
    // 提示组件包着入口时 className 不能是函数，不然样式全丢、挤成一团
    expect(within(nav).getByRole('link', { name: '新对话' })).toHaveClass('kw-sidebar-link', 'is-active');
    expect(within(nav).queryByText('新对话')).toBeNull();
    expect(screen.queryByRole('treeitem', { name: /季度总结/ })).toBeNull();
    expect(window.localStorage.getItem('kw.sidebarCollapsed')).toBe('1');

    await userEvent.click(screen.getByRole('button', { name: '展开侧栏' }));
    expect(await screen.findByRole('treeitem', { name: /季度总结/ })).toBeInTheDocument();
    // 快捷键照官方网页端：⌥⌘B（Windows 上 Ctrl+Alt+B）；原来的 ⌘⇧S 不再认
    fireEvent.keyDown(window, { key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true });
    expect(nav).not.toHaveClass('is-collapsed');
    fireEvent.keyDown(window, { key: '∫', code: 'KeyB', ctrlKey: true, altKey: true });
    await waitFor(() => expect(nav).toHaveClass('is-collapsed'));
    fireEvent.keyDown(window, { key: '∫', code: 'KeyB', metaKey: true, altKey: true });
    await waitFor(() => expect(nav).not.toHaveClass('is-collapsed'));
  });

  it('新对话照官方：键位在入口右边（悬停、聚焦才显示），Ctrl/⌘ + Alt + N 新开对话', async () => {
    api(false);
    renderWithApp(<AppLayout />, { route: '/chat/c1', path: '*' });
    const link = screen.getByRole('link', { name: /新对话/ });
    expect(link).not.toHaveClass('is-active');
    expect(link).toHaveAttribute('aria-keyshortcuts', 'Control+Alt+N');
    expect(within(link).getByText('Alt')).toBeInTheDocument();
    fireEvent.keyDown(window, { code: 'KeyN', key: 'n', ctrlKey: true, altKey: true });
    await waitFor(() => expect(screen.getByRole('link', { name: /新对话/ })).toHaveClass('is-active'));
  });

  it('窄于 768px 时左栏是抽屉：左上角打开，Esc、点遮罩、换页面都关；快捷键开关抽屉，不改宽屏的收起选择', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      ...original(query),
      matches: query === NARROW_QUERY,
    })) as typeof window.matchMedia;
    try {
      api(false);
      const { container } = renderWithApp(<AppLayout />, { route: '/chat/c1', path: '*' });
      const shell = container.querySelector('.kw-shell')!;
      const nav = container.querySelector('nav.kw-sidebar')!;
      await waitFor(() => expect(shell).toHaveClass('is-drawer'));
      expect(shell).not.toHaveClass('is-drawer-open');
      expect(nav).toHaveAttribute('inert');

      await userEvent.click(screen.getByRole('button', { name: '打开侧栏' }));
      expect(shell).toHaveClass('is-drawer-open');
      expect(nav).toHaveAttribute('role', 'dialog');
      expect(nav).toHaveAttribute('aria-modal', 'true');
      expect(container.querySelector('main')).toHaveAttribute('inert');
      // 抽屉里总是展开的
      expect(nav).not.toHaveClass('is-collapsed');
      // 打开时焦点在「新对话」上（不是带悬停提示的「收起侧栏」：提示会先吃掉一次 Esc）
      expect(document.activeElement).toBe(within(nav as HTMLElement).getByRole('link', { name: /新对话/ }));
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(shell).not.toHaveClass('is-drawer-open'));

      await userEvent.click(screen.getByRole('button', { name: '打开侧栏' }));
      await userEvent.click(within(nav as HTMLElement).getByRole('link', { name: '技能' }));
      await waitFor(() => expect(shell).not.toHaveClass('is-drawer-open'));

      await userEvent.click(screen.getByRole('button', { name: '打开侧栏' }));
      fireEvent.click(container.querySelector('.kw-drawer-mask')!);
      expect(shell).not.toHaveClass('is-drawer-open');

      fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true, altKey: true });
      expect(shell).toHaveClass('is-drawer-open');
      fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true, altKey: true });
      expect(shell).not.toHaveClass('is-drawer-open');
      expect(window.localStorage.getItem('kw.sidebarCollapsed')).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });

  it('文档并排打开时侧栏暂时收起：不改用户的选择；这时点展开只取消暂时收起', async () => {
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    expect(nav).not.toHaveClass('is-collapsed');
    act(() => useSidebar.getState().fold(true));
    expect(nav).toHaveClass('is-collapsed');
    expect(window.localStorage.getItem('kw.sidebarCollapsed')).not.toBe('1');
    await userEvent.click(screen.getByRole('button', { name: '展开侧栏' }));
    expect(nav).not.toHaveClass('is-collapsed');
    expect(useSidebar.getState()).toMatchObject({ collapsed: false, folded: false });
    act(() => useSidebar.getState().fold(false));
  });

  it('显示新对话与用户；管理入口不在侧栏，在用户菜单里', async () => {
    api(true);
    renderWithApp(<AppLayout />, {
      route: '/chat',
      path: '*',
      extraRoutes: { '/login': <div>登录页</div>, '/admin': <div>管理后台页</div> },
    });
    expect(screen.getByRole('link', { name: /新对话/ })).toHaveAttribute('href', '/chat');
    expect(await screen.findByText('李雷')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^成员$/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '账号菜单' }));
    await userEvent.click(await screen.findByText('管理后台'));
    expect(await screen.findByText('管理后台页')).toBeInTheDocument();
  });
  it('管理后台：分组的管理导航、返回工作台；用户菜单里不再出现「管理后台」', async () => {
    api(true);
    renderWithApp(<AdminLayout />, { route: '/admin/members', path: '*' });
    expect(await screen.findByRole('navigation', { name: '管理导航' })).toBeInTheDocument();
    for (const name of ['组织与权限', '知识与数据', '智能体与能力', '发布', '运营与合规']) {
      expect(screen.getByText(name)).toBeInTheDocument();
    }
    expect(screen.getByRole('link', { name: '总览' })).toHaveAttribute('href', '/admin/overview');
    for (const name of [
      '成员',
      '部门与用户组',
      '资源授权',
      '知识源',
      '技能管理',
      '工具与 MCP',
      '用量',
      '审计',
    ]) {
      expect(screen.getByRole('link', { name })).toBeInTheDocument();
    }
    expect(screen.getByRole('link', { name: /返回工作台/ })).toHaveAttribute('href', '/chat');
    await userEvent.click(screen.getByRole('button', { name: '账号菜单' }));
    expect(await screen.findByText('个人设置')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /管理后台/ })).not.toBeInTheDocument();
  });

  it('管理后台：成员提交上来的插件，「插件」菜单上显示待处理数（同技能的待审数）', async () => {
    api(true, {
      'GET /api/workspaces/default/plugins/uploads': jsonResponse({
        plugins: [],
        member_plugins: [
          { id: 'pi_1', name: 'team-expense', scope: 'personal', owner: 'u-a', submitted: true },
          { id: 'pi_2', name: 'my-notes', scope: 'personal', owner: 'u-b', submitted: false },
        ],
        settings: { allow_personal: true, blocked: [] },
        cloud_available: true,
      }),
    });
    renderWithApp(<AdminLayout />, { route: '/admin/members', path: '*' });
    const link = await screen.findByRole('link', { name: /^插件/ });
    expect(await within(link).findByLabelText('1 个待处理')).toHaveTextContent('1');
  });

  it('使用端提醒管理员：成员提交上来的技能、插件一共几个，账号按钮和「管理后台」旁边显示，点进去直接到待处理的那一页', async () => {
    const uploads = (submitted: boolean) =>
      jsonResponse({
        plugins: [],
        member_plugins: [{ id: 'pi_1', name: 'team-expense', scope: 'personal', owner: 'u-a', submitted }],
        settings: { allow_personal: true, blocked: [] },
        cloud_available: true,
      });
    api(true, {
      'GET /api/workspaces/default/skill-submissions': jsonResponse({ submissions: [] }),
      'GET /api/workspaces/default/plugins/uploads': uploads(true),
    });
    renderWithApp(<AppLayout />, {
      route: '/chat',
      path: '*',
      extraRoutes: { '/admin/plugins': <div>插件管理页</div> },
    });
    const account = await screen.findByRole('button', { name: '账号菜单，1 个待处理' });
    expect(within(account).getByLabelText('1 个待处理')).toHaveTextContent('1');
    await userEvent.click(account);
    await userEvent.click(await screen.findByRole('menuitem', { name: /管理后台\s*1 个待处理/ }));
    expect(await screen.findByText('插件管理页')).toBeInTheDocument();
  });

  it('使用端提醒：普通成员不去取待处理，账号按钮照旧', async () => {
    const member = api(false);
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await screen.findByRole('treeitem', { name: /季度总结/ });
    expect(screen.getByRole('button', { name: '账号菜单' })).toBeInTheDocument();
    expect(member.find('GET', '/api/workspaces/default/skill-submissions')).toHaveLength(0);
    expect(member.find('GET', '/api/workspaces/default/plugins/uploads')).toHaveLength(0);
  });

  it('使用端的用户菜单里选回答语言，浏览器记住所选；管理后台的菜单里没有这一项', async () => {
    api(false);
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await screen.findByRole('treeitem', { name: /季度总结/ });
    await userEvent.click(screen.getByRole('button', { name: '账号菜单' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /回答语言/ }));
    // 子菜单靠指针移动的方向判断要不要保持展开，jsdom 没有布局，直接点选项，不模拟指针移过去
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'English' }));
    await waitFor(() => expect(useReplyLanguage.getState().language).toBe('en'));
    expect(window.localStorage.getItem('kw.replyLanguage')).toBe('en');
  });

  it('能进两个以上空间时用户菜单里能切换：换成新空间、回到首页、按新空间重新取数据', async () => {
    const calls = api(false, {
      'GET /api/workspaces': jsonResponse([
        { id: 'default', name: '默认空间', role: 'editor' },
        { id: 'ws2', name: '财务部', role: 'admin' },
      ]),
      'GET /api/workspaces/ws2/me/check': jsonResponse({ allowed: true }),
      'GET /api/workspaces/ws2/conversations': jsonResponse({ items: [], next: null }),
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await screen.findByRole('treeitem', { name: /季度总结/ });
    await userEvent.click(screen.getByRole('button', { name: '账号菜单' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /工作空间/ }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '财务部' }));
    await waitFor(() => expect(useWorkspaceStore.getState().id).toBe('ws2'));
    expect(window.localStorage.getItem('kw.workspace')).toBe('ws2');
    // 分页的列表只取一次（置顶的另带 pinned 取，不算在内）
    await waitFor(() =>
      expect(
        calls.find('GET', '/api/workspaces/ws2/conversations').filter((call) => !call.query.has('pinned')),
      ).toHaveLength(1),
    );
  });

  it('只在一个空间里时没有切换空间这一项', async () => {
    api(false, {
      'GET /api/workspaces': jsonResponse([{ id: 'default', name: '默认空间', role: 'editor' }]),
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await userEvent.click(await screen.findByRole('button', { name: '账号菜单' }));
    expect(await screen.findByText('个人设置')).toBeInTheDocument();
    expect(screen.queryByText('工作空间')).not.toBeInTheDocument();
  });

  it('管理后台的用户菜单里没有回答语言', async () => {
    api(true);
    renderWithApp(<AdminLayout />, { route: '/admin/members', path: '*' });
    await userEvent.click(await screen.findByRole('button', { name: '账号菜单' }));
    expect(await screen.findByText('个人设置')).toBeInTheDocument();
    expect(screen.queryByText('回答语言')).not.toBeInTheDocument();
  });

  it('普通成员打开管理后台看到没有权限', async () => {
    api(false);
    renderWithApp(<AdminLayout />, { route: '/admin/members', path: '*' });
    expect(await screen.findByText('没有权限')).toBeInTheDocument();
  });

  it('普通成员看不到管理菜单；退出登录回到登录页', async () => {
    const calls = api(false);
    renderWithApp(<AppLayout />, { route: '/chat', path: '*', extraRoutes: { '/login': <div>登录页</div> } });
    await screen.findByRole('treeitem', { name: /季度总结/ });
    await waitFor(() => expect(calls.find('GET', '/api/workspaces/default/me/check')).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: '账号菜单' }));
    expect(await screen.findByText('个人设置')).toBeInTheDocument();
    expect(screen.queryByText('管理后台')).not.toBeInTheDocument();
    await userEvent.click(await screen.findByText('退出登录'));
    expect(await screen.findByText('登录页')).toBeInTheDocument();
    expect(calls.find('POST', '/api/auth/logout')).toHaveLength(1);
  });
});

describe('品牌与系统设置入口', () => {
  it('侧栏顶部默认显示 KnowWork；系统管理员在管理后台看得到「系统设置」', async () => {
    api(true, {
      'GET /api/system/check': jsonResponse({ allowed: true }),
      'GET /api/brand': jsonResponse({ name: 'KnowWork', logo_url: null }),
    });
    renderWithApp(<AdminLayout />, { route: '/admin/members', path: '*' });
    // 叶子 K 当首字母，整体按 KnowWork 读
    expect(await screen.findByRole('img', { name: 'KnowWork' })).toHaveTextContent('nowWork');
    expect(document.querySelector('.kw-wordmark-k')).toHaveAttribute('src', '/brand/knowwork-k.svg');
    expect(await screen.findByRole('link', { name: '系统设置' })).toHaveAttribute('href', '/admin/system');
    expect(screen.getByRole('link', { name: '模型' })).toHaveAttribute('href', '/admin/models');
    await waitFor(() => expect(document.title).toBe('KnowWork'));
  });

  it('改过品牌后显示自定义图标与名称，标签页标题跟着变；不是系统管理员时没有「系统设置」', async () => {
    api(false, {
      'GET /api/system/check': jsonResponse({ allowed: false }),
      'GET /api/brand': jsonResponse({ name: '星河智能', logo_url: '/api/brand/logo?v=1' }),
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    expect(await screen.findByText('星河智能')).toBeInTheDocument();
    await waitFor(() => expect(document.title).toBe('星河智能'));
    expect(screen.queryByRole('link', { name: '系统设置' })).not.toBeInTheDocument();
  });
});
