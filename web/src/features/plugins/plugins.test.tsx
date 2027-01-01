/**
 * 插件页（主菜单「插件」）：市场里装、已安装里用和卸；自己装的能提交、修改；「添加」只在桌面端；有界面的
 * 「使用」去整页或进对话在右边打开；旧地址跳过来。
 */
import { hueOf } from '../../ui/identity';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router';
import userEvent from '../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../test/render';
import { register, setEnabledExtensions } from '../../slots/registry';
import type { ConversationSource } from '../chat/sources';
import SettingsPage from '../settings/SettingsPage';
import { SidebarMenu } from '../../layout/SidebarMenu';
import { EMPTY, usePluginPages } from '../plugin-pages/store';
import { PinnedPlugins } from './PinnedPlugins';
import PluginsPage from './PluginsPage';

afterEach(() => {
  usePluginPages.setState(EMPTY);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  setEnabledExtensions(undefined);
});

/** 桌面端登记的「本机」来源（在用户电脑上执行）：有它这里才能装个人插件；扩展名 desktop，关掉它就是网页端 */
const refuse = () => Promise.reject(new Error('测试里不发'));
const DEVICE = {
  id: 'device',
  label: '本机',
  description: '在这台电脑上执行',
  server: false,
  start: refuse,
  actions: { check: async () => null, send: refuse, cancel: refuse, decide: refuse, answer: refuse },
} as unknown as ConversationSource;
beforeAll(() => register('chat.sources', DEVICE, 'desktop'));
const onWeb = () => setEnabledExtensions([]);

const B = '/api/workspaces/default';
const GOAL = {
  targets: ['cloud', 'device'],
  key: 'goal',
  name: '长任务目标',
  description: '把一件要做很久的事记成目标',
  source: 'builtin',
};
const PLAN = { key: 'plan', name: '规划模式', description: '先出计划', source: 'builtin' };
const MINE = {
  id: 'pi_' + 'b'.repeat(32),
  name: 'kw-made-1234abcd',
  title: '报销登记',
  version: '1.2.0',
  description: '登记报销单，按月统计',
  scope: 'personal',
  targets: ['device'],
  capabilities: [],
  status: 'ready',
  reason: '',
  enabled: true,
  blocked: false,
  submitted: false,
};
const SHARED = {
  ...MINE,
  id: 'pi_' + 'a'.repeat(32),
  name: 'expense-check',
  title: '报销预审',
  scope: 'workspace',
  targets: ['cloud', 'device'],
};
/** 管理员给我的、有界面的空间插件（登记了什么用 shows 给） */
const DESK = {
  ...SHARED,
  id: 'pi_' + 'c'.repeat(32),
  name: 'kw-desk',
  title: '审批台',
};

function api(uploads: Record<string, unknown>, builtin: readonly unknown[] = [], extra = {}) {
  return routeFetch({
    [`GET ${B}/me/plugins`]: jsonResponse({ plugins: builtin }),
    [`GET ${B}/me/plugins/uploads`]: jsonResponse({
      plugins: [],
      can_install: true,
      cloud_available: true,
      ...uploads,
    }),
    [`GET ${B}/me/plugins/uploads/*/detail`]: jsonResponse({ detail: '' }),
    ...extra,
  });
}

/** 这些插件的页面已经加载好，各登记了整页或右侧标签 */
const shows = (views: Record<string, { page?: string; pane?: string }>) => usePluginPages.setState({ views });

const card = (name: string) => screen.findByRole('article', { name });

function ChatProbe() {
  const state = useLocation().state as {
    openPlugin?: { plugin: string };
    source?: string;
  } | null;
  return (
    <>
      <p>对话：{JSON.stringify(state?.openPlugin)}</p>
      <p>在哪执行：{state?.source ?? '进去再问'}</p>
    </>
  );
}

const PageProbe = () => <p>去了：{useLocation().search}</p>;

function NewChatProbe() {
  const { search, state } = useLocation();
  return (
    <p>
      新对话：{search}
      {JSON.stringify(state)}
    </p>
  );
}

const INSTALLED = '/plugins?tab=installed';
const names = () => screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'));

describe('插件页「市场」', () => {
  it('列上架给我的，装了的按钮变成「使用」；默认安装的也在；自己装的、没通过试装的不在；点「安装」就是打开开关', async () => {
    const calls = api(
      {
        plugins: [
          MINE,
          SHARED,
          { ...DESK, enabled: false },
          { ...DESK, id: 'pi_1', title: '没通过', enabled: false, status: 'failed' },
        ],
      },
      [
        { ...GOAL, enabled: true },
        { ...PLAN, enabled: true },
      ],
      { [`PUT ${B}/me/plugins/uploads/*`]: jsonResponse(DESK) },
    );
    renderWithApp(<PluginsPage />, { route: '/plugins?tab=market' });
    const plan = await card('规划模式');
    expect(names()).toEqual(['审批台', '长任务目标', '规划模式', '报销预审']);
    // 没有命令、也 @ 不了的没有能打开的：按钮位置照样有，只是点不了
    expect(within(plan).getByRole('button', { name: '已安装' })).toBeDisabled();
    expect(within(await card('报销预审')).getByRole('button', { name: '使用「报销预审」' })).toBeEnabled();
    expect(within(plan).queryByRole('button', { name: /^安装/ })).not.toBeInTheDocument();
    const desk = await card('审批台');
    expect(desk).toHaveTextContent('对话工具');
    // 和技能页一样：首字方块按名字取识别色
    const mark = desk.querySelector('.kw-cap-card-mark');
    expect(mark).toHaveClass('kw-id-mark', `is-${hueOf('审批台')}`);
    expect(mark).toHaveTextContent('审');
    await userEvent.click(within(desk).getByRole('button', { name: '安装「审批台」' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/me/plugins/uploads/${DESK.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/me/plugins/uploads/${DESK.id}`)[0]?.body).toEqual({ enabled: true });
    expect(await screen.findByText('已安装，下一句话起就能用')).toBeInTheDocument();
  });

  it('两个以上分类才有分类按钮，和搜索一起筛；没分类的只在「全部」里', async () => {
    const extra = { ...PLAN, key: 'x', name: '合同比对', category: '办公' };
    api({}, [{ ...PLAN, category: '效率' }, extra, { ...PLAN, key: 'y', name: '没分类' }]);
    const both = renderWithApp(<PluginsPage />, { route: '/plugins?tab=market' });
    await card('规划模式');
    const filters = screen.getByRole('group', { name: '分类' });
    await userEvent.click(within(filters).getByRole('button', { name: '办公' }));
    expect(names()).toEqual(['合同比对']);
    await userEvent.click(within(filters).getByRole('button', { name: '全部' }));
    await userEvent.type(screen.getByPlaceholderText('搜索插件'), '没分');
    expect(names()).toEqual(['没分类']);
    await userEvent.type(screen.getByPlaceholderText('搜索插件'), '没有的');
    expect(screen.getByText('没有找到匹配的')).toBeInTheDocument();
    both.unmount();
    api({}, [extra]);
    renderWithApp(<PluginsPage />, { route: '/plugins?tab=market' });
    await card('合同比对');
    expect(screen.queryByRole('group', { name: '分类' })).not.toBeInTheDocument();
  });

  it('网页端：只能仅桌面端可用的照样能装，写明去哪用；什么都没上架时说清楚', async () => {
    onWeb();
    api({ plugins: [{ ...DESK, targets: ['device'], enabled: false }] });
    const first = renderWithApp(<PluginsPage />, { route: '/plugins?tab=market' });
    const desk = await card('审批台');
    expect(desk).toHaveTextContent('仅桌面端可用');
    expect(within(desk).getByRole('button', { name: /^安装/ })).toBeInTheDocument();
    first.unmount();
    api({ plugins: [{ ...DESK, targets: ['device'], enabled: true }] });
    const second = renderWithApp(<PluginsPage />, { route: '/plugins?tab=market' });
    expect(within(await card('审批台')).getByRole('button', { name: '仅桌面端可用' })).toBeDisabled();
    second.unmount();
    api({ plugins: [] });
    renderWithApp(<PluginsPage />, { route: '/plugins?tab=market' });
    expect(await screen.findByText('市场里还没有插件')).toBeInTheDocument();
  });
});

describe('插件页「已安装」', () => {
  it('空间给的、自己装的在一个列表里，都能卸；没装的不在', async () => {
    const calls = api(
      { plugins: [MINE, SHARED] },
      [
        { ...GOAL, enabled: true },
        { ...PLAN, enabled: true },
        { ...PLAN, key: 'z', name: '没装的', enabled: false },
      ],
      { [`PUT ${B}/me/plugins/plan`]: jsonResponse({ key: 'plan', enabled: false }) },
    );
    renderWithApp(<PluginsPage />, { route: '/plugins' });
    expect(await screen.findByRole('tab', { name: '我的插件' })).toHaveAttribute('aria-selected', 'true');
    const goal = await card('长任务目标');
    expect(names()).toEqual(['长任务目标', '规划模式', '报销登记', '报销预审']);
    expect(await card('报销登记')).toHaveTextContent('仅自己可用');
    expect(goal).toHaveTextContent('对话工具');
    expect(goal.querySelector('.kw-cap-card-lock')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    // 点名字打开详情，不另放「查看」
    await userEvent.click(within(goal).getByRole('button', { name: '长任务目标' }));
    expect(await screen.findByRole('dialog', { name: '长任务目标' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(await card('规划模式')).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '卸载' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/me/plugins/plan`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/me/plugins/plan`)[0]?.body).toEqual({ enabled: false });
  });

  it('一个都没装：指去市场', async () => {
    api({ plugins: [] }, [{ ...PLAN, enabled: false }]);
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    await userEvent.click(await screen.findByRole('button', { name: '去市场看看' }));
    expect(await card('规划模式')).toBeInTheDocument();
  });

  it('同时有页面和工具时，主按钮打开页面，更多操作允许单独进入对话', async () => {
    api({ plugins: [{ ...DESK, has_chat_tools: true }] });
    shows({ [DESK.id]: { page: 'desk' } });
    renderWithApp(<PluginsPage />, {
      route: '/plugins',
      path: '/plugins',
      extraRoutes: { '/chat': <NewChatProbe /> },
    });
    const desk = await card('审批台');
    expect(within(desk).getByRole('button', { name: '使用「审批台」' })).toBeEnabled();
    await userEvent.click(within(desk).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '在对话中使用' }));
    expect(await screen.findByText(/新对话：.*mentions/)).toHaveTextContent(DESK.id);
  });

  it('页面加载失败时提示重试，不跳到空对话', async () => {
    api({ plugins: [{ ...DESK, page: { client: { places: ['page'] } } }] });
    shows({ [DESK.id]: {} });
    renderWithApp(<PluginsPage />, {
      route: '/plugins',
      path: '/plugins',
      extraRoutes: { '/chat': <NewChatProbe /> },
    });
    await userEvent.click(within(await card('审批台')).getByRole('button', { name: '使用「审批台」' }));
    expect(await screen.findByText('插件页面未能加载，请刷新后重试')).toBeInTheDocument();
    expect(screen.queryByText(/新对话：/)).toBeNull();
  });

  it('有整页的「使用」去那一页；只有右侧标签的进新对话、带上要打开的插件', async () => {
    api({ plugins: [DESK] });
    const page = {
      route: INSTALLED,
      path: '/plugins',
      extraRoutes: { '/p/:id': <p>整页</p>, '/chat': <NewChatProbe /> },
    };
    shows({ [DESK.id]: { page: 'desk', pane: 'desk-tab' } });
    const full = renderWithApp(<PluginsPage />, page);
    await userEvent.click(within(await card('审批台')).getByRole('button', { name: '使用「审批台」' }));
    expect(await screen.findByText('整页')).toBeInTheDocument();
    full.unmount();
    shows({ [DESK.id]: { pane: 'desk-tab' } });
    renderWithApp(<PluginsPage />, page);
    await userEvent.click(within(await card('审批台')).getByRole('button', { name: '使用「审批台」' }));
    expect(await screen.findByText(`新对话：{"openPlugin":{"plugin":"${DESK.id}"}}`)).toBeInTheDocument();
  });

  it('页面代码还没加载完就点「使用」：等它加载好再去，不当成没有界面的', async () => {
    api({
      plugins: [{ ...DESK, page: { client: { places: ['page'], ignored: [], hosts: [] }, methods: [] } }],
    });
    shows({});
    renderWithApp(<PluginsPage />, {
      route: INSTALLED,
      path: '/plugins',
      extraRoutes: { '/p/:id': <p>整页</p>, '/chat': <NewChatProbe /> },
    });
    await userEvent.click(within(await card('审批台')).getByRole('button', { name: '使用「审批台」' }));
    expect(screen.queryByText(/新对话：/)).not.toBeInTheDocument();
    act(() => shows({ [DESK.id]: { page: 'desk' } }));
    expect(await screen.findByText('整页')).toBeInTheDocument();
  });

  it('最近在哪段对话里打开过它、那段对话还能用它：「使用」回到那里，不新建', async () => {
    shows({ [DESK.id]: { pane: 'desk-tab' } });
    window.localStorage.setItem('kw:plugin-conversations', JSON.stringify({ [DESK.id]: 'c7' }));
    const calls = api({ plugins: [DESK] }, [], {
      [`GET ${B}/conversations/c7/plugins`]: jsonResponse({
        plugins: [{ id: DESK.id, name: DESK.name, title: DESK.title, tools: [] }],
      }),
    });
    renderWithApp(<PluginsPage />, {
      route: INSTALLED,
      path: '/plugins',
      extraRoutes: { '/chat/:conversationId': <ChatProbe /> },
    });
    await userEvent.click(within(await card('审批台')).getByRole('button', { name: '使用「审批台」' }));
    expect(await screen.findByText(`对话：{"plugin":"${DESK.id}"}`)).toBeInTheDocument();
    expect(calls.find('POST', `${B}/conversations`)).toHaveLength(0);
    // 最近那段可能在本机执行，不能当成云端的
    expect(screen.getByText('在哪执行：进去再问')).toBeInTheDocument();
    window.localStorage.clear();
  });

  it('只适用于本机对话的预置插件：网页端写「仅桌面端可用」，不给「使用」', async () => {
    onWeb();
    api(
      { plugins: [] },
      [
        {
          ...GOAL,
          key: 'computer-use',
          name: '电脑操作',
          enabled: true,
          targets: ['device'],
          own_settings: true,
        },
      ],
      {
        [`GET ${B}/conversations/mention-options`]: jsonResponse({
          plugins: [{ id: 'computer-use', title: '电脑操作', tools: ['cua'] }],
        }),
      },
    );
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    expect(await card('电脑操作')).toHaveTextContent('仅桌面端可用');
    expect(screen.queryByRole('button', { name: /^使用/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /更多操作/ }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['卸载']);
  });

  it('没界面的「使用」：进新对话带着 @ 或命令；一个工具都用不了的不放', async () => {
    const goal = { ...GOAL, enabled: true, commands: [{ name: 'goal', description: '' }] };
    const web = {
      key: 'web',
      name: '联网搜索',
      description: '',
      source: 'builtin',
      enabled: true,
      targets: ['cloud', 'device'],
    };
    api({ plugins: [SHARED] }, [goal, web, { ...web, key: 'x', name: '缺配置' }], {
      [`GET ${B}/conversations/mention-options`]: jsonResponse({
        plugins: [{ id: 'web', title: 'web', tools: ['t'] }],
      }),
    });
    const sent: Record<string, string> = {
      长任务目标: '{"text":"/goal "}',
      联网搜索: '{"mentions":[{"type":"plugin","id":"web","name":"联网搜索"}]}',
      报销预审: `{"mentions":[{"type":"plugin","id":"${SHARED.id}","name":"报销预审"}]}`,
    };
    for (const [name, state] of Object.entries(sent)) {
      const page = renderWithApp(<PluginsPage />, {
        route: INSTALLED,
        path: '/plugins',
        extraRoutes: { '/chat': <NewChatProbe /> },
      });
      const button = await within(await card(name)).findByRole('button', { name: `使用「${name}」` });
      expect(within(await card('缺配置')).queryByRole('button', { name: /^使用/ })).toBeNull();
      await userEvent.click(button);
      expect(await screen.findByText(`新对话：${state}`)).toBeInTheDocument();
      page.unmount();
    }
  });

  it('只给本机的：桌面端进本机新对话（有界面的打开界面，没有的 @）；网页端不放按钮，写「仅桌面端可用」', async () => {
    const tool = { ...MINE, id: 'pi_' + 'd'.repeat(32), title: '字数统计' };
    shows({ [MINE.id]: { pane: 'mine-tab' } });
    api({ plugins: [MINE, tool] }, [], {
      [`GET ${B}/conversations/c7/plugins`]: jsonResponse({
        plugins: [{ id: MINE.id, name: MINE.name, title: MINE.title, tools: [] }],
      }),
    });
    const page = { route: INSTALLED, path: '/plugins', extraRoutes: { '/chat': <NewChatProbe /> } };
    const first = renderWithApp(<PluginsPage />, page);
    await userEvent.click(within(await card('报销登记')).getByRole('button', { name: '使用「报销登记」' }));
    expect(
      await screen.findByText(`新对话：?place=device{"openPlugin":{"plugin":"${MINE.id}"}}`),
    ).toBeInTheDocument();
    first.unmount();
    // 最近在哪段本机对话里打开过，就回到那里，不多出一段空对话
    window.localStorage.setItem('kw:plugin-conversations', JSON.stringify({ [MINE.id]: 'c7' }));
    const again = renderWithApp(<PluginsPage />, {
      ...page,
      extraRoutes: { '/chat/:conversationId': <ChatProbe /> },
    });
    await userEvent.click(within(await card('报销登记')).getByRole('button', { name: '使用「报销登记」' }));
    expect(await screen.findByText(`对话：{"plugin":"${MINE.id}"}`)).toBeInTheDocument();
    again.unmount();
    window.localStorage.clear();
    const second = renderWithApp(<PluginsPage />, page);
    await userEvent.click(within(await card('字数统计')).getByRole('button', { name: /^使用/ }));
    expect(await screen.findByText(/^新对话：\?place=device\{"mentions"/)).toBeInTheDocument();
    second.unmount();
    onWeb();
    renderWithApp(<PluginsPage />, page);
    for (const name of ['报销登记', '字数统计']) {
      const shown = await card(name);
      expect(shown).toHaveTextContent('仅桌面端可用');
      expect(within(shown).queryByRole('button', { name: /^使用/ })).not.toBeInTheDocument();
    }
  });

  it('没通过试装的不给「使用」', async () => {
    api({ plugins: [{ ...DESK, title: '没通过', status: 'failed', reason: '激活失败' }] });
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    const failed = await card('没通过');
    expect(failed).toHaveTextContent('激活失败');
    expect(within(failed).queryByRole('button', { name: /^使用/ })).not.toBeInTheDocument();
  });
});

describe('固定到侧栏', () => {
  const pinned = (over: object) => ({ ...SHARED, pinned: true, pinned_for_all: false, ...over });

  it('父菜单隐藏后不再提示可以固定，已固定的仍能取消', async () => {
    api({ plugins: [pinned({}), DESK] }, [], {
      [`GET ${B}/menu`]: jsonResponse({ items: [{ key: '/plugins', place: 'hidden' }] }),
    });
    renderWithApp(<PluginsPage />);
    const first = await card('报销预审');
    expect(first).not.toHaveTextContent('已固定在');
    expect(within(await card('审批台')).queryByRole('button', { name: /固定到/ })).toBeNull();
    await userEvent.click(within(first).getByRole('button', { name: /更多操作/ }));
    expect(await screen.findByRole('menuitem', { name: '取消固定' })).toBeInTheDocument();
  });

  it.each(['main', 'more', 'hidden'])(
    '已有独立菜单时去重，隐藏菜单后仍然保留个人固定记录（%s）',
    async (place) => {
      const calls = api({ plugins: [{ ...DESK, pinned: true }] }, [], {
        [`GET ${B}/menu`]: jsonResponse({
          items: [
            { key: '/p/desk', place, label: '审批入口' },
            { key: '/plugins', place: 'main', label: '应用' },
          ],
        }),
      });
      usePluginPages.setState({
        views: { [DESK.id]: { page: 'desk' } },
        menus: [{ id: 'desk', label: '审批台', defaultHidden: true }],
      });
      renderWithApp(
        <>
          <SidebarMenu collapsed={false} />
          <PluginsPage />
        </>,
      );
      const desk = await card('审批台');
      if (place === 'more') await userEvent.click(await screen.findByRole('button', { name: '更多' }));
      if (place === 'hidden') {
        expect(await screen.findByRole('link', { name: '审批台' })).toHaveAttribute('href', '/p/desk');
        expect(desk).toHaveTextContent('已固定在「应用」下方');
        expect(within(desk).getByRole('button', { name: '取消固定' })).toBeEnabled();
      } else {
        expect(await screen.findByRole('link', { name: '审批入口' })).toHaveAttribute('href', '/p/desk');
        expect(screen.queryByRole('link', { name: '审批台' })).toBeNull();
        expect(desk).toHaveTextContent('审批入口');
        expect(within(desk).queryByRole('button', { name: '取消固定' })).toBeNull();
      }
      expect(calls.calls.some((c) => c.method !== 'GET')).toBe(false);
    },
  );

  it('卡片图钉固定、取消固定；这里用不了的不能固定', async () => {
    onWeb();
    const calls = api({ plugins: [SHARED, { ...DESK, pinned: true, pinned_for_all: true }, MINE] }, [], {
      [`PUT ${B}/me/plugins/uploads/*/pin`]: jsonResponse(SHARED),
    });
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    const pick = async (name: string, item: string) => {
      await userEvent.click(within(await card(name)).getByRole('button', { name: item }));
    };
    await pick('报销预审', '固定到「插件」下方');
    await waitFor(() =>
      expect(calls.find('PUT', `${B}/me/plugins/uploads/${SHARED.id}/pin`)).toHaveLength(1),
    );
    expect(calls.find('PUT', `${B}/me/plugins/uploads/${SHARED.id}/pin`)[0]?.body).toEqual({ pinned: true });
    await pick('审批台', '取消固定');
    await waitFor(() => expect(calls.find('PUT', `${B}/me/plugins/uploads/${DESK.id}/pin`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/me/plugins/uploads/${DESK.id}/pin`)[0]?.body).toEqual({ pinned: false });
    await userEvent.click(within(await card('报销登记')).getByRole('button', { name: /更多操作/ }));
    await screen.findByRole('menuitem', { name: '卸载' });
    expect(within(await card('报销登记')).queryByRole('button', { name: /固定到/ })).not.toBeInTheDocument();
  });

  it('侧栏：管理员固定的在前，没装的、这里用不了的不列；点了和「使用」一样；多于 5 个收进「更多」', async () => {
    onWeb();
    const more = ['乙', '丙', '丁', '戊'].map((title, i) =>
      pinned({ id: `pi_${String(i).repeat(32)}`, title }),
    );
    api({
      plugins: [
        pinned({}),
        ...more,
        pinned({ id: 'pi_' + 'd'.repeat(32), title: '周报整理', pinned_for_all: true }),
        pinned({ id: 'pi_' + 'e'.repeat(32), title: '卸过的', enabled: false }),
        { ...MINE, pinned: true },
        { ...SHARED, id: 'pi_' + 'f'.repeat(32), title: '没固定的' },
      ],
    });
    renderWithApp(<PinnedPlugins collapsed={false} />, {
      route: '/plugins',
      path: 'plugins',
      extraRoutes: { chat: <NewChatProbe /> },
    });
    const list = await screen.findByRole('group', { name: '固定的插件' });
    const shown = () =>
      within(list)
        .getAllByRole('button')
        .map((item) => item.querySelector('.kw-sidebar-link-label')?.textContent ?? item.textContent);
    expect(shown()).toEqual(['周报整理', '报销预审', '乙', '丙', '丁', '更多（1）']);
    await userEvent.click(within(list).getByRole('button', { name: '更多（1）' }));
    expect(shown()).toEqual(['周报整理', '报销预审', '乙', '丙', '丁', '戊', '收起']);
    await userEvent.click(within(list).getByRole('button', { name: '周报整理' }));
    expect(await screen.findByText(new RegExp('d'.repeat(32)))).toBeInTheDocument();
  });

  it('侧栏收起、没固定过：什么都不显示', async () => {
    api({ plugins: [pinned({})] });
    const { container } = renderWithApp(<PinnedPlugins collapsed />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.querySelector('.kw-sidebar-pins')).toBeNull();
  });
});

describe('插件页自己装的插件', () => {
  it('停用了的写「已停用」、放「启用」；提交给空间先问一遍；空间插件没有提交', async () => {
    const calls = api({ plugins: [{ ...MINE, enabled: false }, DESK] }, [], {
      [`PUT ${B}/me/plugins/uploads/*`]: jsonResponse(MINE),
      [`POST ${B}/me/plugins/uploads/*/submit`]: jsonResponse({ ...MINE, submitted: true }),
    });
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    const mine = await card('报销登记');
    expect(mine).toHaveTextContent('已停用');
    await userEvent.click(within(mine).getByRole('button', { name: '启用「报销登记」' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/me/plugins/uploads/${MINE.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/me/plugins/uploads/${MINE.id}`)[0]?.body).toEqual({ enabled: true });

    await userEvent.click(within(await card('审批台')).getByRole('button', { name: /更多操作/ }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['卸载']);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(mine).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '提交给管理员审核' }));
    const ask = await screen.findByRole('dialog', { name: '提交「报销登记」给管理员审核？' });
    expect(calls.find('POST', `${B}/me/plugins/uploads/${MINE.id}/submit`)).toHaveLength(0);
    await userEvent.click(within(ask).getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/me/plugins/uploads/${MINE.id}/submit`)).toHaveLength(1),
    );
  });

  it('自己装的卸载要确认，删的是登记', async () => {
    const calls = api({ plugins: [MINE] }, [], {
      [`DELETE ${B}/me/plugins/uploads/*`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    await userEvent.click(within(await card('报销登记')).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '卸载' }));
    const ask = await screen.findByRole('dialog', { name: '卸载「报销登记」？' });
    await userEvent.click(within(ask).getByRole('button', { name: '卸载' }));
    await waitFor(() => expect(calls.find('DELETE', `${B}/me/plugins/uploads/${MINE.id}`)).toHaveLength(1));
  });

  it('提交了的能撤回；管理员退回的卡片上写原因，改好了能再提交', async () => {
    const REJECTED = {
      ...MINE,
      id: 'pi_' + 'c'.repeat(32),
      title: '周报助手',
      rejection: '和「报销预审」重复',
    };
    const calls = api({ plugins: [{ ...MINE, submitted: true }, REJECTED] }, [], {
      [`POST ${B}/me/plugins/uploads/*/withdraw`]: jsonResponse(MINE),
      [`POST ${B}/me/plugins/uploads/*/submit`]: jsonResponse({
        ...REJECTED,
        submitted: true,
        rejection: '',
      }),
    });
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    const waiting = await card('报销登记');
    expect(waiting).toHaveTextContent('已提交，等管理员审核');
    await userEvent.click(within(waiting).getByRole('button', { name: /更多操作/ }));
    expect(screen.queryByRole('menuitem', { name: '提交给管理员审核' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('menuitem', { name: '撤回提交' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/me/plugins/uploads/${MINE.id}/withdraw`)).toHaveLength(1),
    );

    const rejected = await card('周报助手');
    expect(rejected).toHaveTextContent('提交被退回');
    expect(rejected).toHaveTextContent('管理员退回了提交：和「报销预审」重复。改好以后可以再提交');
    await userEvent.click(within(rejected).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '提交给管理员审核' }));
    await userEvent.click(await screen.findByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/me/plugins/uploads/${REJECTED.id}/submit`)).toHaveLength(1),
    );
  });

  it('空间插件改过的新版本还在试装、没通过：原来那一版照常可用，卡片上写明', async () => {
    api({
      plugins: [
        { ...DESK, update: { version: '1.3.0', status: 'checking', reason: '' } },
        {
          ...DESK,
          id: 'pi_' + 'f'.repeat(32),
          title: '合同提醒',
          update: { version: '2.0.0', status: 'failed', reason: '激活失败' },
        },
      ],
    });
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    const checking = await card('审批台');
    expect(checking).toHaveTextContent('新版本试装中…');
    const failed = await card('合同提醒');
    expect(failed).toHaveTextContent('新版本没通过');
    expect(failed).toHaveTextContent('新版本 2.0.0 没通过检查，还在用原来那一版：激活失败');
    expect(within(failed).getByRole('button', { name: '使用「合同提醒」' })).toBeInTheDocument();
  });

  it('空间插件还在试装的卡片里写明；没开试装时详情写明没在服务端试装', async () => {
    api({
      plugins: [
        { ...DESK, title: '考勤', status: 'checking' },
        { ...DESK, id: 'pi_' + 'e'.repeat(32), title: 'offline' },
      ],
      cloud_available: false,
    });
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    const checking = await card('考勤');
    expect(checking).toHaveTextContent(/正在试装/);
    await userEvent.click(within(await card('offline')).getByRole('button', { name: 'offline' }));
    const sheet = await screen.findByRole('dialog', { name: 'offline' });
    expect(within(sheet).getByText(/没有在服务端试装/)).toBeInTheDocument();
  });

  it('有自己设置页的：桌面端在「…」里给「设置」，网页端打不开不给', async () => {
    let usable = true;
    register('plugins.page', { usable: () => usable, to: (name) => `/plugins/page?name=${name}` });
    api({ plugins: [{ ...SHARED, name: 'cfg', title: '有设置', capabilities: ['official-config'] }] });
    const page = { route: INSTALLED, path: '/plugins', extraRoutes: { '/plugins/page': <PageProbe /> } };
    const view = renderWithApp(<PluginsPage />, page);
    await userEvent.click(within(await card('有设置')).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '设置' }));
    expect(await screen.findByText('去了：?name=cfg')).toBeInTheDocument();
    view.unmount();
    usable = false;
    renderWithApp(<PluginsPage />, page);
    await userEvent.click(within(await card('有设置')).getByRole('button', { name: /更多操作/ }));
    await screen.findByRole('menuitem', { name: '卸载' });
    expect(screen.queryByRole('menuitem', { name: '设置' })).not.toBeInTheDocument();
  });

  it('网页端：没有「添加」和「修改」，自己装的能提交、卸载', async () => {
    onWeb();
    api({ plugins: [MINE] });
    renderWithApp(<PluginsPage />, { route: INSTALLED });
    const own = await card('报销登记');
    expect(screen.queryByRole('button', { name: '添加插件' })).not.toBeInTheDocument();
    await userEvent.click(within(own).getByRole('button', { name: '「报销登记」的更多操作' }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
      '提交给管理员审核',
      '卸载',
    ]);
  });
});

describe('插件页「添加」（桌面端）', () => {
  const sync = vi.fn(async () => undefined);
  beforeAll(() =>
    register(
      'plugins.add',
      {
        usable: () => true,
        sync,
        create: { to: '/chat?place=device', state: { text: '做一个' } },
        edit: (title) => ({ to: '/chat?place=device', state: { text: `改${title}` } }),
      },
      'desktop',
    ),
  );
  afterEach(() => sync.mockClear());
  const page = { route: INSTALLED, path: '/plugins', extraRoutes: { '/chat': <NewChatProbe /> } };
  const add = async (item: string) => {
    await userEvent.click(await screen.findByRole('button', { name: '添加插件' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: item }));
  };

  it('从 npm 安装：登记好就在列表里看着下载，下载完让这台电脑马上装上', async () => {
    const pulling = { ...MINE, title: 'dsh-context', status: 'checking' };
    let plugins: readonly unknown[] = [];
    const calls = api({}, [], {
      [`GET ${B}/me/plugins/uploads`]: () =>
        jsonResponse({ plugins, can_install: true, npm_available: true, cloud_available: true }),
      [`POST ${B}/me/plugins/uploads/npm`]: () => {
        plugins = [pulling];
        return jsonResponse(pulling, 202);
      },
    });
    renderWithApp(<PluginsPage />, page);
    await add('从 npm 安装');
    const dialog = await screen.findByRole('dialog', { name: '从 npm 安装插件' });
    await userEvent.type(within(dialog).getByLabelText('包名'), 'dsh-context');
    await userEvent.type(within(dialog).getByLabelText('版本'), '0.98.0');
    await userEvent.click(within(dialog).getByRole('button', { name: '安装' }));
    const shown = await card('dsh-context');
    expect(calls.find('POST', `${B}/me/plugins/uploads/npm`)[0]?.body).toEqual({
      name: 'dsh-context',
      version: '0.98.0',
    });
    expect(shown).toHaveTextContent('正在从 npm 下载插件和依赖…');
    expect(sync).not.toHaveBeenCalled();
    plugins = [{ ...pulling, status: 'ready' }];
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(1), { timeout: 4000 });
  });

  it('装本机的插件包：传完让这台电脑马上装上；市场里装、卸也一样', async () => {
    const calls = api({ plugins: [{ ...DESK, enabled: false }] }, [], {
      [`POST ${B}/me/plugins/uploads`]: jsonResponse(MINE, 201),
      [`PUT ${B}/me/plugins/uploads/*`]: jsonResponse(DESK),
    });
    renderWithApp(<PluginsPage />, { ...page, route: '/plugins?tab=market' });
    await userEvent.click(await screen.findByRole('button', { name: '安装「审批台」' }));
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    await add('安装本机的插件包');
    const dialog = await screen.findByRole('dialog', { name: '安装本机的插件包' });
    const file = new File([new Uint8Array([31, 139, 8, 0])], 'a-1.0.0.tgz', { type: 'application/gzip' });
    fireEvent.change(within(dialog).getByLabelText('选择插件压缩包'), { target: { files: [file] } });
    await userEvent.click(within(dialog).getByRole('button', { name: '上传' }));
    await waitFor(() => expect(calls.find('POST', `${B}/me/plugins/uploads`)).toHaveLength(1));
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
  });

  it('创建、修改：开扩展给的那段新对话；部署不能从 npm 装时菜单里没有它', async () => {
    api({ plugins: [MINE] });
    const first = renderWithApp(<PluginsPage />, page);
    await card('报销登记');
    await userEvent.click(await screen.findByRole('button', { name: '添加插件' }));
    expect(await screen.findByRole('menuitem', { name: '安装本机的插件包' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '从 npm 安装' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: '创建插件' }));
    expect(await screen.findByText('新对话：?place=device{"text":"做一个"}')).toBeInTheDocument();
    first.unmount();
    renderWithApp(<PluginsPage />, page);
    await userEvent.click(within(await card('报销登记')).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '修改' }));
    expect(await screen.findByText('新对话：?place=device{"text":"改报销登记"}')).toBeInTheDocument();
  });

  it('空间不许自己装：没有「添加」和「修改」，写明原因', async () => {
    api({ plugins: [{ ...MINE, blocked: true }], can_install: false });
    renderWithApp(<PluginsPage />, page);
    expect(await screen.findByText('这个空间没有开放成员自己安装插件')).toBeInTheDocument();
    const own = await card('报销登记');
    expect(own).toHaveTextContent('管理员已禁用');
    expect(screen.queryByRole('button', { name: '添加插件' })).not.toBeInTheDocument();
    await userEvent.click(within(own).getByRole('button', { name: /更多操作/ }));
    expect(screen.queryByRole('menuitem', { name: '修改' })).not.toBeInTheDocument();
  });
});

describe('个人设置的旧地址', () => {
  it('「我的插件」的旧地址跳到「已安装」', async () => {
    api({ plugins: [MINE] });
    renderWithApp(<SettingsPage />, {
      route: '/settings?tab=plugins',
      path: '/settings',
      extraRoutes: { '/plugins': <PluginsPage /> },
    });
    expect(await card('报销登记')).toBeInTheDocument();
  });
});
