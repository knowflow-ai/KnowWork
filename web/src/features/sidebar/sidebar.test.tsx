import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { jsonResponse, ME, renderWithApp, routeFetch } from '../../test/render';
import { AppLayout } from '../../layout/AppLayout';
import type { ConversationSummary } from '../../api/conversations';
import { useSidebar } from '../../stores/sidebar';
import { useSidebarOverlays } from './overlays';
import { organization, toSessionList, toStatusSnapshot } from './sessionModel';
import { workspaceView } from './viewStore';

const CONV = '/api/workspaces/default/conversations';
const minutes = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

function conv(
  id: string,
  title: string,
  ago: number,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    title,
    source: '',
    preset: '',
    createdAt: minutes(ago + 1),
    updatedAt: minutes(ago),
    running: false,
    waiting: null,
    unread: false,
    failed: false,
    pinnedAt: null,
    archivedAt: null,
    ...extra,
  };
}

const PAGE1 = [
  conv('c1', '季度总结', 1),
  conv('c2', '', 2),
  conv('c3', '合同条款对比', 3, { waiting: 'approval' }),
  conv('c4', '整理周报', 4, { running: true }),
];
const PAGE2 = [
  conv('c5', '我的报销额度', 60, { source: 'wecom' }),
  conv('c6', '本机文件整理', 61, { source: 'device' }),
];
const PINNED = conv('p1', '个人助理（飞书）', 5000, { source: 'feishu', pinnedAt: minutes(1) });

function api(extra = {}) {
  return routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    'GET /api/workspaces/default/me/check': jsonResponse({ allowed: false }),
    [`GET ${CONV}`]: (call) => {
      if (call.query.get('pinned') === 'true') return jsonResponse({ items: [PINNED] });
      return call.query.get('before')
        ? jsonResponse({ items: PAGE2, next: null })
        : jsonResponse({ items: PAGE1, next: '2026-12-01T00:00:00+00:00' });
    },
    [`GET ${CONV}/search`]: jsonResponse({ items: [{ ...PAGE1[2], snippet: '' }] }),
    ...extra,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  useSidebar.setState({ collapsed: false, folded: false });
  useSidebarOverlays.setState({ renameRequest: null, archiveRequest: null, toast: null });
  workspaceView.actions.setArchivedFilter('default');
});

const rows = () => screen.getAllByRole('treeitem').map((row) => row.textContent ?? '');
const row = (title: RegExp) => screen.getByRole('treeitem', { name: title });

async function openMenu(title: string) {
  const target = await screen.findByRole('treeitem', { name: new RegExp(title) });
  await userEvent.click(within(target).getByRole('button', { name: `对话“${title}”的操作` }));
  return screen.findByRole('menu');
}

describe('左栏会话区（官方组件）', () => {
  it('有在跑的定时任务的对话，行首一个时钟（读屏念几个任务）；暂停的、对话删了的不算', async () => {
    const schedule = (id: string, conversation: string, extra = {}) => ({
      id,
      title: id,
      prompt: '',
      kind: 'daily',
      time: '09:00',
      time_zone: 'Asia/Shanghai',
      status: 'active',
      scheduled_at: '2026-12-20T01:00:00Z',
      conversation_id: conversation,
      ...extra,
    });
    api({
      'GET /api/workspaces/default/me/schedules': jsonResponse({
        items: [
          schedule('每日简报', 'c1'),
          schedule('周报提醒', 'c2', { status: 'paused' }),
          schedule('旧任务', 'c4', { conversation_gone: true }),
        ],
      }),
    });
    renderWithApp(<AppLayout />, { route: '/chat/c3', path: '*' });
    const first = await screen.findByRole('treeitem', { name: /季度总结/ });
    await waitFor(() => expect(first.querySelector('[data-session-schedule-mark]')).not.toBeNull());
    expect(first.querySelector('[data-session-schedule-mark]')).toHaveTextContent('1 个定时任务');
    expect(row(/未命名/).querySelector('[data-session-schedule-mark]')).toBeNull();
    expect(row(/整理周报/).querySelector('[data-session-schedule-mark]')).toBeNull();
  });

  it('置顶的排最前；分页取，滚到快到底才取下一页；状态、来源、未命名照官方显示', async () => {
    const { calls } = api();
    renderWithApp(<AppLayout />, { route: '/chat/c1', path: '*' });
    await screen.findByRole('treeitem', { name: /季度总结/ });
    // 一开始只取第一页（加上置顶的）
    expect(screen.queryByRole('treeitem', { name: /本机文件整理/ })).toBeNull();
    expect(calls.filter((call) => call.query.get('before')).length).toBe(0);
    // 列表滚到离底部不到一屏：取下一页
    const tree = screen.getByRole('tree');
    for (const [key, value] of Object.entries({ scrollHeight: 900, clientHeight: 400, scrollTop: 200 })) {
      Object.defineProperty(tree, key, { configurable: true, value });
    }
    fireEvent.scroll(tree);
    // 网页端是官方分组视图，云端对话一组：新取来的照官方水位线收在「展开其余」里
    await userEvent.click(await screen.findByRole('button', { name: /^展开其余 \d+ 个对话$/ }));
    await screen.findByRole('treeitem', { name: /本机文件整理/ });
    // 第一行是组名「云端对话」，置顶的排在组里最前
    const texts = rows();
    expect(texts[0]).toBe('云端对话');
    expect(texts[1]).toContain('个人助理（飞书）');
    expect(texts[1]).toContain('飞书');
    expect(texts.some((text) => text.startsWith('未命名'))).toBe(true);
    expect(row(/合同条款对比/)).toHaveTextContent('待审批');
    expect(row(/我的报销额度/)).toHaveTextContent('企业微信');
    expect(row(/本机文件整理/)).toHaveTextContent('本机');
    expect(row(/季度总结/)).toHaveAttribute('aria-selected', 'true');
  });

  it('网页端：云端对话自成一组，照官方水位线先露 5 条，「展开其余 N 个对话」再露；点展开时顺手取下一页', async () => {
    const plain = Array.from({ length: 8 }, (_, index) => conv(`w${index}`, `普通对话 ${index}`, 30 + index));
    const { calls } = routeFetch({
      'GET /api/auth/me': jsonResponse(ME),
      'GET /api/workspaces/default/me/check': jsonResponse({ allowed: false }),
      [`GET ${CONV}`]: (call) => {
        if (call.query.get('pinned') === 'true') return jsonResponse({ items: [] });
        return call.query.get('before')
          ? jsonResponse({ items: [conv('w9', '更早的对话', 900)], next: null })
          : jsonResponse({ items: plain, next: '2026-11-01T00:00:00+00:00' });
      },
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await screen.findByRole('treeitem', { name: /普通对话 0/ });
    expect(screen.getByText('云端对话')).toBeInTheDocument();
    expect(screen.getAllByRole('treeitem', { name: /普通对话/ })).toHaveLength(5);
    // 分组时不因为填不满左栏就一直往后取
    expect(calls.filter((call) => call.query.get('before')).length).toBe(0);
    await userEvent.click(screen.getByRole('button', { name: '展开其余 3 个对话' }));
    await waitFor(() => expect(calls.filter((call) => call.query.get('before')).length).toBe(1));
    expect(await screen.findByRole('treeitem', { name: /普通对话 7/ })).toBeInTheDocument();
  });

  it('「…」菜单：改名走官方对话框，删除要确认、删掉当前的回到新对话', async () => {
    const calls = api({
      [`PATCH ${CONV}/*`]: jsonResponse({ id: 'c1', title: '年度总结' }),
      [`DELETE ${CONV}/*`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<AppLayout />, {
      route: '/chat/c1',
      path: '*',
      extraRoutes: { '/chat': <div>新对话页</div> },
    });
    const menu = await openMenu('季度总结');
    expect(within(menu).getByText('置顶对话')).toBeInTheDocument();
    expect(within(menu).getByText('复制对话编号')).toBeInTheDocument();
    expect(within(menu).getByText('归档对话')).toBeInTheDocument();
    await userEvent.click(within(menu).getByText('重命名'));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByRole('textbox');
    await userEvent.clear(input);
    await userEvent.type(input, '年度总结{Enter}');
    await waitFor(() => expect(calls.find('PATCH', `${CONV}/c1`)[0]?.body).toEqual({ title: '年度总结' }));

    // 右侧工作区在这台浏览器里存的这段对话的停靠面，删对话时一起清掉
    window.localStorage.setItem('dsh.sidebar-right.v1.c1', '{}');
    await userEvent.click(within(await openMenu('季度总结')).getByText('删除对话'));
    const confirmDialog = await screen.findByRole('dialog', { name: '删除对话「季度总结」？' });
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(calls.find('DELETE', `${CONV}/c1`)).toHaveLength(1));
    expect(await screen.findByText('新对话页')).toBeInTheDocument();
    expect(window.localStorage.getItem('dsh.sidebar-right.v1.c1')).toBeNull();
  });

  it('静止的直接归档，提示条带撤销；撤销就取消归档', async () => {
    const calls = api({
      [`PUT ${CONV}/*/archive`]: jsonResponse({}),
      [`DELETE ${CONV}/*/archive`]: jsonResponse({}),
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await userEvent.click(within(await openMenu('季度总结')).getByText('归档对话'));
    await waitFor(() => expect(calls.find('PUT', `${CONV}/c1/archive`)).toHaveLength(1));
    await userEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(calls.find('DELETE', `${CONV}/c1/archive`)).toHaveLength(1));
  });

  it('还有工作在跑的：弹官方「停止并归档」，确认后带 stop 再归档', async () => {
    const calls = api({
      [`PUT ${CONV}/*/archive`]: (call: { query: URLSearchParams }) =>
        call.query.get('stop') === 'true'
          ? jsonResponse({})
          : jsonResponse(
              {
                detail: {
                  code: 'conversation_active',
                  message: '这段对话还有工作在进行',
                  activity: [{ kind: 'turn' }],
                },
              },
              409,
            ),
    });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await userEvent.click(within(await openMenu('整理周报')).getByText('归档对话'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('整理周报');
    await userEvent.click(within(dialog).getByRole('button', { name: /停止并归档/ }));
    await waitFor(() =>
      expect(calls.find('PUT', `${CONV}/c4/archive`).map((call) => call.query.get('stop'))).toEqual([
        null,
        'true',
      ]),
    );
  });

  it('置顶走业务服务；⌥⌘K 展开区头搜索（官方网页端键位，⌘K 留给浏览器），搜得到问过的对话', async () => {
    const calls = api({ [`PUT ${CONV}/*/pin`]: jsonResponse({}) });
    renderWithApp(<AppLayout />, { route: '/chat', path: '*' });
    await userEvent.click(within(await openMenu('季度总结')).getByText('置顶对话'));
    await waitFor(() => expect(calls.find('PUT', `${CONV}/c1/pin`)).toHaveLength(1));

    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true });
    // 只按 ⌘K 不算（网页上留给浏览器）：搜索框没拿到焦点
    expect(document.activeElement?.getAttribute('placeholder')).not.toBe('搜索对话');
    fireEvent.keyDown(window, { key: '˚', code: 'KeyK', metaKey: true, altKey: true });
    const search = await screen.findByPlaceholderText('搜索对话');
    await waitFor(() => expect(search).toHaveFocus());
    await userEvent.type(search, '合同');
    expect(await screen.findByRole('treeitem', { name: /合同\s*条款对比/ })).toBeInTheDocument();
    // 命中的词标亮；搜完就停，不因为命中并进列表又重新搜
    expect(document.querySelector('mark')).toHaveTextContent('合同');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(calls.find('GET', `${CONV}/search`)).toHaveLength(1);
  });
});

describe('业务服务数据 → 官方数据', () => {
  const items = [
    conv('a', '甲', 1, { waiting: 'input', unread: true, failed: true }),
    conv('b', '乙', 2, { pinnedAt: '2026-12-01T00:00:00Z' }),
    conv('c', '丙', 3, { pinnedAt: '2026-12-02T00:00:00Z' }),
    conv('d', '丁', 4, { archivedAt: '2026-12-03T00:00:00Z', pinnedAt: '2026-12-03T00:00:00Z' }),
  ];

  it('状态：等回答对官方 question，失败只在没看过时算', () => {
    const status = toStatusSnapshot(items);
    expect(status.get('a' as never)).toMatchObject({
      pendingInteraction: { kind: 'question' },
      completionUnread: true,
      completionFailed: true,
    });
    expect(status.get('b' as never)?.pendingInteraction).toBeUndefined();
  });

  it('置顶最近的在前，已归档的不算置顶', () => {
    expect(organization(items)).toEqual({ pinnedSessionIds: ['c', 'b'], archivedSessionIds: ['d'] });
  });

  it('当前打开的那段记在 mainView 上（官方靠它认当前行）', () => {
    const list = toSessionList(items, 'b', false);
    expect(list.byId['b' as never]?.retainedBy).toEqual({ mainView: 1 });
    expect(list.byId['a' as never]?.retainedBy).toEqual({});
    expect(list.phase).toBe('ready');
  });
});
