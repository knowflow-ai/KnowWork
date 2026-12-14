/**
 * 插件页（主菜单「插件」，原来个人设置的「我的插件」）：卡片式，「可以用的」按空间提供的、我的分组，各自开关；
 * 「我的插件」管理自己装的（上传、扩展的创建与修改、提交到空间；个人插件只给本机对话用，只在桌面端给上传）；带界面的
 * 「打开」先建对话、预热，再进去打开；个人设置的旧地址跳过来。
 */
import { hueOf } from '../../ui/identity';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router';
import userEvent from '../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../test/render';
import { register, setEnabledExtensions } from '../../slots/registry';
import type { ConversationSource } from '../chat/sources';
import SettingsPage from '../settings/SettingsPage';
import PluginsPage from './PluginsPage';

afterEach(() => {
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
  locked: false,
  blocked: false,
  submitted: false,
  ui: [{ id: 'list', title: '报销', placement: 'panel', app: 'ui/app.jsx' }],
};
const SHARED = {
  ...MINE,
  id: 'pi_' + 'a'.repeat(32),
  name: 'expense-check',
  title: '报销预审',
  scope: 'workspace',
  targets: ['cloud', 'device'],
  locked: true,
  ui: [],
};
/** 管理员给我的、带界面的空间插件（云端对话里能打开） */
const DESK = {
  ...SHARED,
  id: 'pi_' + 'c'.repeat(32),
  name: 'kw-desk',
  title: '审批台',
  locked: false,
  ui: [{ id: 'list', title: '审批', placement: 'panel', app: 'ui/app.jsx' }],
};
const archive = () => new File([new Uint8Array([31, 139, 8, 0])], 'p.tgz', { type: 'application/gzip' });

function api(uploads: Record<string, unknown>, builtin: readonly unknown[] = [], extra = {}) {
  return routeFetch({
    [`GET ${B}/me/plugins`]: jsonResponse({ plugins: builtin }),
    [`GET ${B}/me/plugins/uploads`]: jsonResponse({
      plugins: [],
      can_install: true,
      can_install_device: true,
      cloud_available: true,
      ...uploads,
    }),
    [`GET ${B}/me/plugins/uploads/*/detail`]: jsonResponse({ detail: '' }),
    ...extra,
  });
}

const card = (name: string) => screen.findByRole('article', { name });

function ChatProbe() {
  const state = useLocation().state as { openPlugin?: { plugin: string; ui: string } } | null;
  return <p>对话：{JSON.stringify(state?.openPlugin)}</p>;
}

describe('插件页「可以用的」', () => {
  it('空间提供的、我的分两组；管理员开着的不放开关、写「管理员已开启」，可选的自己开关', async () => {
    const calls = api(
      { plugins: [MINE, SHARED] },
      [
        { ...GOAL, enabled: true, locked: true },
        { ...PLAN, enabled: false, locked: false },
      ],
      { [`PUT ${B}/me/plugins/plan`]: jsonResponse({ key: 'plan', enabled: true, locked: false }) },
    );
    renderWithApp(<PluginsPage />, { route: '/plugins' });
    const space = await screen.findByRole('region', { name: '空间提供的' });
    expect(
      within(space)
        .getAllByRole('article')
        .map((item) => item.getAttribute('aria-label')),
    ).toEqual(['长任务目标', '规划模式', '报销预审']);
    // 和技能页一样：首字方块按名字取识别色
    const mark = within(space).getByRole('article', { name: '报销预审' }).querySelector('.kw-cap-card-mark');
    expect(mark).toHaveClass('kw-id-mark', `is-${hueOf('报销预审')}`);
    expect(mark).toHaveTextContent('报');
    expect(
      within(screen.getByRole('region', { name: '我的' })).getByRole('article', { name: '报销登记' }),
    ).toHaveTextContent('我的 · 有界面 · v1.2.0');
    // 灰掉的开关看着像关了：管理员定了的不放开关，左下角写明（2026-12-12 设计稿）
    const locked = await card('长任务目标');
    expect(within(locked).queryByRole('switch')).not.toBeInTheDocument();
    expect(locked.querySelector('.kw-cap-card-lock')).toHaveTextContent('管理员已开启');
    expect(within(await card('报销预审')).queryByRole('switch')).not.toBeInTheDocument();
    expect(await card('报销预审')).toHaveTextContent('管理员已开启');
    // 没有界面的，底部一个「查看」打开详情
    await userEvent.click(within(locked).getByRole('button', { name: '查看「长任务目标」' }));
    expect(await screen.findByRole('dialog', { name: '长任务目标' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    const optional = within(await card('规划模式')).getByRole('switch');
    await userEvent.click(optional);
    await waitFor(() => expect(calls.find('PUT', `${B}/me/plugins/plan`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/me/plugins/plan`)[0]?.body).toEqual({ enabled: true });
    // 分组就是来源，不另设「全部 / 空间 / 我的」筛选（「我的」和页签重复）
    expect(screen.queryByRole('radio', { name: '我的' })).not.toBeInTheDocument();
  });

  it('带界面的「打开」：先建一段对话、预热，再进去带上要打开的界面', async () => {
    const calls = api({ plugins: [DESK] }, [], {
      [`POST ${B}/conversations`]: jsonResponse({ id: 'c9', title: '报销' }, 201),
      [`POST ${B}/conversations/c9/warm`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<PluginsPage />, {
      route: '/plugins',
      path: '/plugins',
      extraRoutes: { '/chat/:conversationId': <ChatProbe /> },
    });
    await userEvent.click(within(await card('审批台')).getByRole('button', { name: '打开' }));
    expect(await screen.findByText(`对话：{"plugin":"${DESK.id}","ui":"list"}`)).toBeInTheDocument();
    expect(calls.find('POST', `${B}/conversations`)[0]?.body).toMatchObject({ title: '审批' });
    expect(calls.find('POST', `${B}/conversations/c9/warm`)).toHaveLength(1);
  });

  it('最近在哪段对话里打开过它、那段对话还能用它：「打开」回到那里，不新建', async () => {
    window.localStorage.setItem('kw:plugin-conversations', JSON.stringify({ [DESK.id]: 'c7' }));
    const calls = api({ plugins: [DESK] }, [], {
      [`GET ${B}/conversations/c7/plugin-uis`]: jsonResponse({
        onDevice: false,
        plugins: [{ id: DESK.id, name: DESK.name, title: DESK.title, version: '1', tools: [], ui: DESK.ui }],
      }),
    });
    renderWithApp(<PluginsPage />, {
      route: '/plugins',
      path: '/plugins',
      extraRoutes: { '/chat/:conversationId': <ChatProbe /> },
    });
    await userEvent.click(within(await card('审批台')).getByRole('button', { name: '打开' }));
    expect(await screen.findByText(`对话：{"plugin":"${DESK.id}","ui":"list"}`)).toBeInTheDocument();
    expect(calls.find('POST', `${B}/conversations`)).toHaveLength(0);
    window.localStorage.clear();
  });

  it('没有界面（旧写法的对话卡片不算）、没通过试装、只给本机对话的（个人插件都是）不给「打开」', async () => {
    api({
      plugins: [
        {
          ...DESK,
          id: 'pi_' + 'c'.repeat(31) + '1',
          title: '卡片类',
          ui: [{ id: 'c', title: '卡', placement: 'conversation', tools: ['x'] }],
        },
        { ...DESK, id: 'pi_' + 'd'.repeat(32), title: '没通过', status: 'failed', reason: '激活失败' },
        { ...DESK, id: 'pi_' + 'e'.repeat(32), title: '本机的', targets: ['device'] },
        MINE,
      ],
    });
    renderWithApp(<PluginsPage />, { route: '/plugins' });
    for (const name of ['卡片类', '没通过', '本机的', '报销登记'])
      expect(within(await card(name)).queryByRole('button', { name: '打开' })).not.toBeInTheDocument();
    expect(await card('没通过')).toHaveTextContent('激活失败');
  });
});

describe('插件页「我的插件」', () => {
  it('只列自己装的：能开关、能提交到空间、能再传；扩展登记的「修改」只在个人插件上', async () => {
    const { register } = await import('../../slots/registry');
    register('plugins.item.actions', {
      Component: ({ plugin }) => <button type="button">改 {plugin.title}</button>,
    });
    const calls = api({ plugins: [MINE, SHARED] }, [], {
      [`PUT ${B}/me/plugins/uploads/*`]: jsonResponse({ ...MINE, enabled: false }),
      [`POST ${B}/me/plugins/uploads`]: jsonResponse(MINE, 201),
      [`POST ${B}/me/plugins/uploads/*/submit`]: jsonResponse({ ...MINE, submitted: true }),
    });
    renderWithApp(<PluginsPage />, { route: '/plugins?tab=mine' });
    const mine = await card('报销登记');
    expect(screen.queryByRole('article', { name: '报销预审' })).not.toBeInTheDocument();
    expect(within(mine).getByRole('button', { name: '改 报销登记' })).toBeInTheDocument();
    await userEvent.click(within(mine).getByRole('switch'));
    await waitFor(() => expect(calls.find('PUT', `${B}/me/plugins/uploads/${MINE.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/me/plugins/uploads/${MINE.id}`)[0]?.body).toEqual({ enabled: false });

    await userEvent.click(within(mine).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '提交到空间' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/me/plugins/uploads/${MINE.id}/submit`)).toHaveLength(1),
    );

    await userEvent.click(screen.getByRole('button', { name: '上传插件' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('checkbox', { name: /云端对话/ })).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('选择插件压缩包'), { target: { files: [archive()] } });
    await userEvent.click(within(dialog).getByRole('button', { name: '上传' }));
    await waitFor(() => expect(calls.find('POST', `${B}/me/plugins/uploads`)).toHaveLength(1));
    expect(calls.find('POST', `${B}/me/plugins/uploads`)[0]?.query.get('targets')).toBe('device');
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
    renderWithApp(<PluginsPage />, { route: '/plugins?tab=mine' });
    const waiting = await card('报销登记');
    expect(waiting).toHaveTextContent('已提交到空间');
    await userEvent.click(within(waiting).getByRole('button', { name: /更多操作/ }));
    expect(screen.queryByRole('menuitem', { name: '提交到空间' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('menuitem', { name: '撤回提交' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/me/plugins/uploads/${MINE.id}/withdraw`)).toHaveLength(1),
    );

    const rejected = await card('周报助手');
    expect(rejected).toHaveTextContent('提交被退回');
    expect(rejected).toHaveTextContent('管理员退回了提交：和「报销预审」重复。改好以后可以再提交');
    await userEvent.click(within(rejected).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '提交到空间' }));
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
    renderWithApp(<PluginsPage />, { route: '/plugins' });
    const checking = await card('审批台');
    expect(checking).toHaveTextContent('已开启 · 新版本试装中…');
    expect(within(checking).getByRole('switch')).toBeEnabled();
    const failed = await card('合同提醒');
    expect(failed).toHaveTextContent('已开启 · 新版本没通过');
    expect(failed).toHaveTextContent('新版本 v2.0.0没通过试装，还在用原来那一版：激活失败');
    expect(within(failed).getByRole('button', { name: '打开' })).toBeInTheDocument();
  });

  it('空间插件还在试装的不放开关、卡片里写明；没开试装时详情写明没在服务端试装', async () => {
    api({
      plugins: [
        { ...DESK, title: '考勤', status: 'checking' },
        { ...DESK, id: 'pi_' + 'e'.repeat(32), title: 'offline', ui: [] },
      ],
      cloud_available: false,
    });
    renderWithApp(<PluginsPage />, { route: '/plugins' });
    const checking = await card('考勤');
    expect(within(checking).queryByRole('switch')).not.toBeInTheDocument();
    expect(checking).toHaveTextContent(/正在试装/);
    await userEvent.click(within(await card('offline')).getByRole('button', { name: 'offline' }));
    const sheet = await screen.findByRole('dialog', { name: 'offline' });
    expect(within(sheet).getByText(/没有在服务端试装/)).toBeInTheDocument();
  });

  it('扩展的按钮（例如「创建插件」）：能装个人插件时放出来；空间不许装、网页端（开不了本机对话）不放', async () => {
    const { register } = await import('../../slots/registry');
    register('plugins.actions', { children: <button type="button">扩展的按钮</button> });
    api({ cloud_available: false });
    const first = renderWithApp(<PluginsPage />, { route: '/plugins?tab=mine' });
    expect(await screen.findByRole('button', { name: '扩展的按钮' })).toBeInTheDocument();
    first.unmount();
    vi.unstubAllGlobals();
    api({ can_install: false, can_install_device: false });
    const second = renderWithApp(<PluginsPage />, { route: '/plugins?tab=mine' });
    expect(await screen.findByText(/没有开放成员自己安装/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '扩展的按钮' })).not.toBeInTheDocument();
    second.unmount();
    vi.unstubAllGlobals();
    onWeb();
    api({});
    renderWithApp(<PluginsPage />, { route: '/plugins?tab=mine' });
    expect(await screen.findByText(/请在桌面端安装/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '扩展的按钮' })).not.toBeInTheDocument();
  });

  it('个人插件只装给本机对话：上传框里只有本机；网页端、空间不许给本机对话装时没有上传入口，写明原因', async () => {
    api({ cloud_available: true });
    const first = renderWithApp(<PluginsPage />, { route: '/plugins?tab=mine' });
    await userEvent.click(await screen.findByRole('button', { name: '上传插件' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('checkbox', { name: /云端对话/ })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: /本机对话/ })).toBeChecked();
    first.unmount();
    vi.unstubAllGlobals();
    api({ can_install_device: false });
    const second = renderWithApp(<PluginsPage />, { route: '/plugins?tab=mine' });
    expect(await screen.findByText(/没有开放成员自己安装/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上传插件' })).not.toBeInTheDocument();
    second.unmount();
    vi.unstubAllGlobals();
    onWeb();
    api({});
    renderWithApp(<PluginsPage />, { route: '/plugins?tab=mine' });
    expect(await screen.findByText(/请在桌面端安装/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上传插件' })).not.toBeInTheDocument();
  });
});

describe('个人设置的旧地址', () => {
  it('「我的插件」的旧地址跳到插件页的「我的插件」', async () => {
    api({ plugins: [MINE] });
    renderWithApp(<SettingsPage />, {
      route: '/settings?tab=plugins',
      path: '/settings',
      extraRoutes: { '/plugins': <PluginsPage /> },
    });
    expect(await card('报销登记')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '我的插件' })).toHaveAttribute('aria-selected', 'true');
  });
});
