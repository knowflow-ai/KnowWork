import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { BookOpen } from '@openai/apps-sdk-ui/components/Icon';
import { buildRoutes } from '../app/router';
import { Composer } from '../features/chat/components/Composer';
import ModelsPage from '../features/admin/models/ModelsPage';
import UsagePage from '../features/admin/UsagePage';
import SettingsPage from '../features/settings/SettingsPage';
import { adminNav, ADMIN_NAV, SYSTEM_NAV, systemNav } from '../layout/nav';
import { Sidebar } from '../layout/Sidebar';
import { jsonResponse, ME, renderWithApp, routeFetch } from '../test/render';
import userEvent from '../test/user';
import { isExtensionEnabled, register, setEnabledExtensions, slotItems } from './registry';

describe('前端插槽', () => {
  afterEach(() => setEnabledExtensions(undefined));

  it('条目标了所属扩展：扩展没启用时不显示（装了、没授权的不留一个点开就加载失败的菜单）', () => {
    // 用这个文件里别的测试不看的插槽，免得留下的条目串到别的测试里
    register('insights.base.action', { sourceId: 'x', label: '开着的扩展', to: () => '/x-on' }, 'demo-on');
    register(
      'insights.base.action',
      { sourceId: 'x', label: '没授权的扩展', to: () => '/x-off' },
      'demo-off',
    );
    const labels = () => slotItems('insights.base.action').map((item) => item.label);
    expect(labels()).toEqual(expect.arrayContaining(['开着的扩展', '没授权的扩展']));
    setEnabledExtensions(['demo-on']);
    expect(labels()).toContain('开着的扩展');
    expect(labels()).not.toContain('没授权的扩展');
    expect(slotItems('insights.base.action')).toBe(slotItems('insights.base.action'));
    expect(isExtensionEnabled('demo-off')).toBe(false);
    setEnabledExtensions(undefined);
    expect(labels()).toContain('没授权的扩展');
  });

  it('没启用的扩展的页面：路由照样挂着，打开时跳回首页', async () => {
    register('app.routes', { path: 'x-off-page', element: <p>没授权的页面</p> }, 'demo-off');
    const route = slotItems('app.routes').find((r) => r.path === 'x-off-page')!;
    setEnabledExtensions([]);
    renderWithApp(<>{route.element}</>, {
      route: '/x-off-page',
      path: '/x-off-page',
      extraRoutes: { '/': <p>首页</p> },
    });
    expect(await screen.findByText('首页')).toBeInTheDocument();
    expect(screen.queryByText('没授权的页面')).not.toBeInTheDocument();
  });

  it('开源构建时插槽都是空的，菜单与路由和内置的一样', () => {
    expect(slotItems('admin.nav')).toEqual([]);
    expect(adminNav().map((group) => group.items.length)).toEqual(
      ADMIN_NAV.map((group) => group.items.length),
    );
  });

  it('扩展的菜单项插进同名分组，没有的分组新起一组', () => {
    register('admin.nav', {
      group: '智能体与能力',
      item: { to: '/admin/library', label: '扩展能力', icon: <BookOpen /> },
      before: 1,
    });
    register('admin.nav', { group: '扩展', item: { to: '/admin/x', label: '扩展页', icon: <BookOpen /> } });
    const groups = adminNav();
    const access = groups.find((group) => group.label === '智能体与能力')!;
    expect(access.items.map((item) => item.label)).toEqual([
      '技能管理',
      '扩展能力',
      '工具与 MCP',
      '插件管理',
    ]);
    expect(groups.at(-1)?.label).toBe('扩展');
    // 内置导航不被改动
    expect(ADMIN_NAV.find((group) => group.label === '智能体与能力')!.items).toHaveLength(3);
  });

  it('扩展的系统菜单项（例如空间管理）排在「模型」后面，内置的系统分组不被改动', () => {
    register('system.nav', { to: '/admin/workspaces', label: '空间管理', icon: <BookOpen /> });
    expect(systemNav().items.map((item) => item.label)).toEqual([
      '模型',
      '空间管理',
      '登录方式',
      '系统设置',
      '运行面板',
    ]);
    expect(SYSTEM_NAV.items).toHaveLength(4);
  });

  it('扩展的页面挂在兜底跳转之前', () => {
    register('admin.routes', { path: 'library', element: <p>知识库管理</p> });
    register('app.routes', { path: 'library', element: <p>知识库</p> });
    const routes = buildRoutes();
    // 外壳下面先是一层出错兜底（errorElement，没有路径），页面挂在它下面
    const pages = (path: string) =>
      routes.find((route) => route.path === path)!.children![0]!.children!.map((r) => r.path);
    const admin = pages('/admin');
    const app = pages('/');
    expect(admin.slice(-2)).toEqual(['library', '*']);
    expect(app.slice(-2)).toEqual(['library', '*']);
  });

  it('个人设置页带上扩展的标签页', async () => {
    register('settings.tabs', { key: 'library', label: '我的知识库', children: <p>知识库偏好</p> });
    renderWithApp(<SettingsPage />);
    expect(await screen.findByRole('tab', { name: '我的知识库' })).toBeInTheDocument();
  });

  it('API Key 的权限范围带上扩展登记的，列表里也按它的中文名显示；没启用的扩展的范围不给选', async () => {
    routeFetch({
      'GET /api/auth/me': jsonResponse(ME),
      'GET /api/auth/devices': jsonResponse([]),
      'GET /api/auth/api-keys': jsonResponse([
        {
          id: 'k1',
          name: '外部智能体',
          prefix: 'ak_1',
          scopes: ['demo:read'],
          workspaceId: 'default',
          createdAt: '2026-12-01T00:00:00+00:00',
          expiresAt: null,
          lastUsedAt: null,
          revoked: false,
        },
      ]),
    });
    register('settings.apiKeyScopes', { value: 'demo:read', label: '演示数据（对外 MCP）' }, 'demo-on');
    register('settings.apiKeyScopes', { value: 'off:read', label: '没授权的范围' }, 'demo-off');
    setEnabledExtensions(['demo-on']);
    renderWithApp(<SettingsPage />, { route: '/settings?tab=api-keys' });
    expect(await screen.findByText('演示数据（对外 MCP）')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /创建 API Key/ }));
    expect(await screen.findByRole('checkbox', { name: '演示数据（对外 MCP）' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '使用对话' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '没授权的范围' })).not.toBeInTheDocument();
  });

  it('管理后台「模型」页带上扩展的标签页，排在内置标签之后', async () => {
    routeFetch({
      'GET /api/system/model-providers': jsonResponse([]),
      'GET /api/system/models': jsonResponse([]),
      'GET /api/system/check': jsonResponse({ allowed: true }),
    });
    register('admin.models.tabs', { key: 'structure', label: '结构增强', children: <p>结构增强配置</p> });
    renderWithApp(<ModelsPage />);
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['模型', '厂商', '文档解析', '结构增强']);
  });

  it('使用端侧栏在「新对话」「技能」「插件」下面放扩展的入口', async () => {
    routeFetch({
      'GET /api/auth/me': jsonResponse(ME),
      'GET /api/workspaces/default/conversations': jsonResponse({ items: [], next: null }),
      'GET /api/brand': jsonResponse({ name: 'KnowWork', logo_url: null }),
    });
    register('app.nav', { to: '/library', label: '知识库', icon: <BookOpen /> });
    renderWithApp(<Sidebar />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    await within(nav).findByRole('link', { name: '技能' }); // 菜单要等空间设置取回来
    // 只取入口名字（新对话后面还有快捷键）
    const links = Array.from(nav.querySelectorAll('a')).map(
      (link) => link.querySelector('.kw-sidebar-link-label')?.textContent ?? link.textContent,
    );
    expect(links.slice(0, 4)).toEqual(['新对话', '技能', '插件', '知识库']);
  });

  it('侧栏入口下面可以挂子项，收起时子项拿得到 collapsed；只在正好是这个地址时选中的入口，到子项的页面不跟着亮', async () => {
    routeFetch({
      'GET /api/auth/me': jsonResponse(ME),
      'GET /api/workspaces/default/conversations': jsonResponse({ items: [], next: null }),
      'GET /api/brand': jsonResponse({ name: 'KnowWork', logo_url: null }),
    });
    register('app.nav', {
      to: '/experts',
      end: true,
      label: '专家',
      icon: <BookOpen />,
      Sub: ({ collapsed }) =>
        collapsed ? null : (
          <a href="/experts/ex_1" className="kw-sidebar-link">
            经营分析
          </a>
        ),
    });
    renderWithApp(<Sidebar />, { route: '/experts/ex_1' });
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    await within(nav).findByRole('link', { name: '技能' }); // 菜单要等空间设置取回来
    // 只取入口名字（新对话后面还有快捷键）
    const links = Array.from(nav.querySelectorAll('a')).map(
      (link) => link.querySelector('.kw-sidebar-link-label')?.textContent ?? link.textContent,
    );
    // 注册表跨用例保留（上一条注册的知识库还在），只看子项紧跟在它的入口后面
    expect(links.slice(links.indexOf('专家'), links.indexOf('专家') + 2)).toEqual(['专家', '经营分析']);
    expect(screen.getByRole('link', { name: '专家' })).not.toHaveClass('is-active');
  });

  it('输入框外左上角放扩展的一小段，拿得到会话 id 与回答方式；固定了回答方式的输入框不放', () => {
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse({
        bases: [],
        services: [],
        skills: [],
      }),
    });
    register('chat.composer.top', {
      Component: ({ conversationId, answerMode }) => (
        <span>
          范围条 {conversationId ?? '新对话'} {answerMode}
        </span>
      ),
    });
    const send = async () => undefined;
    const { unmount } = renderWithApp(<Composer running={false} onSend={send} conversationId="c1" />);
    expect(screen.getByText('范围条 c1 agent')).toBeInTheDocument();
    unmount();
    renderWithApp(<Composer running={false} onSend={send} answerMode="analytics_model" />);
    expect(screen.queryByText(/范围条/)).toBeNull();
  });

  it('输入框上的扩展可以让它暂时发不出去：发送按钮不可点、回车只提示原因，字留着；放开了又能发', async () => {
    routeFetch({
      'GET /api/workspaces/default/conversations/mention-options': jsonResponse({
        bases: [],
        services: [],
        skills: [],
      }),
    });
    const gate = { reason: null as string | null };
    register('chat.composer.top', {
      Component: ({ conversationId, block, running }) => {
        useEffect(() => {
          if (conversationId === 'c-quota') block(gate.reason);
        }, [conversationId, block, running]);
        return null;
      },
    });
    const send = vi.fn(async () => undefined);
    function Harness() {
      const [running, setRunning] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setRunning((was) => !was)}>
            一轮开始
          </button>
          <Composer running={running} onSend={send} conversationId="c-quota" />
        </>
      );
    }
    gate.reason = '本月额度已用完，12 月 1 日恢复';
    renderWithApp(<Harness />);
    const box = screen.getByRole('textbox');
    await userEvent.type(box, '汇总一下差旅费用');
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    expect(box).toHaveValue('汇总一下差旅费用');
    gate.reason = null;
    await userEvent.click(screen.getByRole('button', { name: '一轮开始' }));
    // 回答中发送按钮照官方叫「排队发送」
    expect(screen.getByRole('button', { name: '排队发送' })).toBeEnabled();
  });

  it('管理后台「用量」：扩展加了标签页才出标签栏，「统计」在最前；网址里的 tab 打开那一页', async () => {
    routeFetch({
      'GET /api/workspaces/default/usage': jsonResponse([]),
      'GET /api/workspaces/default/members': jsonResponse([]),
    });
    const { unmount } = renderWithApp(<UsagePage />);
    expect(await screen.findByRole('heading', { name: '用量' })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).toBeNull();
    unmount();
    register('admin.usage.tabs', { key: 'quota', label: '额度', children: <p>本月额度概况</p> });
    renderWithApp(<UsagePage />, { route: '/admin/usage?tab=quota' });
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['统计', '额度']);
    expect(screen.getByText('本月额度概况')).toBeInTheDocument();
  });

  it('个人设置「我的用量」最上面放扩展的一块，下面照旧是用量明细', async () => {
    routeFetch({
      'GET /api/workspaces/default/usage/me': jsonResponse([]),
      'GET /api/me/api-keys': jsonResponse([]),
    });
    register('settings.usage.top', { children: <p>本月额度还剩 1.4 万</p> });
    renderWithApp(<SettingsPage />, { route: '/settings?tab=usage' });
    expect(await screen.findByText('本月额度还剩 1.4 万')).toBeInTheDocument();
  });

  it('左栏的状态按钮：展开时在账号旁边', async () => {
    register('app.sidebar.status', {
      Component: ({ compact }) => <button>{compact ? '点' : '状态'}</button>,
    });
    routeFetch({ 'GET /api/auth/me': jsonResponse(ME) });
    renderWithApp(<Sidebar />);
    const button = await screen.findByRole('button', { name: '状态' });
    expect(button.closest('.kw-sidebar-footer')).not.toBeNull();
  });
});
