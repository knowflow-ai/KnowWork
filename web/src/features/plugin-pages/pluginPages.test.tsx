/** 官方写法的插件页面在我们的前端里跑：真的官方加载器、插槽和渲染器，只有取代码那一步换成假的（jsdom 不执行脚本）。 */
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../test/render';
import { register } from '../../slots/registry';
import { SidebarMenu } from '../../layout/SidebarMenu';
import { WorkspacePane } from '../workspace-pane/WorkspacePane';
import { controller, surfaceOf } from '../workspace-pane/pane';
import { graphOf, pagesToLoad } from './graph';
import SidebarMenuPage from '../admin/sidebarMenu/SidebarMenuPage';
import PluginPage from './PluginPage';
import { PluginPagesHost } from './PluginPagesHost';
import { usePluginPages } from './store';
import { useToolDoneNotice } from './toolDone';
import type { ChatState } from '../chat/events/types';
import { showPluginPages } from './usePluginPagesSync';
import type { PluginPage as Listed } from '../../api/pluginPages';

const h = React.createElement;
const page = (name: string, more: Partial<Listed> = {}): Listed => ({
  id: `pi_${name}`,
  name,
  title: name,
  digest: name.padEnd(64, '0'),
  service: '',
  external: [],
  onDevice: false,
  ...more,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 插件代码没有类型
type Ctx = Record<string, any>;
/** 插件的客户端代码：apply(ctx)，按包名给 */
const code: Record<string, (ctx: Ctx) => void> = {};

const DESK = page('desk', { title: '工作台', service: 'contractDesk' });
const panel = (id: string, label: string, body: () => React.ReactNode) => (ctx: Ctx) => {
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register({ name: 'sidebar.panellist', id, label: () => label }, () => h('i', null, '▣')),
  );
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, body));
};

function desk(ctx: Ctx) {
  function Desk() {
    const [rows, setRows] = React.useState('还没取');
    const [notified, setNotified] = React.useState(0);
    const api = ctx.remote.contractDesk;
    // 同一个服务、同一个方法要一直是同一个对象，不然写进依赖就停不下来
    const effects = React.useRef(0);
    React.useEffect(() => {
      effects.current += 1;
      if (effects.current > 1) setNotified((count) => count + 100);
      return ctx.knowwork.onToolDone(['desk_add'], () => setNotified((count) => count + 1));
    }, [api, api.list]);
    const run = (method: string) => () =>
      void ctx.remote.contractDesk[method]('待审批').then(setRows, (error: Error) => setRows(error.message));
    return h(
      'div',
      null,
      h('h1', null, rows),
      h('p', null, `通知 ${notified} 次`),
      h('button', { onClick: run('list') }, '取数'),
      h('button', { onClick: run('approve') }, '同意'),
      h('button', { onClick: () => ctx.knowwork.newChat('帮我看看这份合同') }, '问智能体'),
    );
  }
  panel('desk', '工作台', Desk)(ctx);
  ctx.effect(() =>
    ctx.sidebarRightTabs.register({ id: 'desk', kind: 'desk', title: () => '工作台', guide: [] }),
  );
  ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: 'desk' },
      ({ sessionId, useTabInfo }: { sessionId: string; useTabInfo: () => Ctx }) =>
        h('p', null, `右侧 ${sessionId} ${useTabInfo().tab.kind}`),
    ),
  );
}

beforeEach(() => {
  // 官方加载器往 <head> 里挂 <script>：这里照地址里的摘要找到插件，直接登记它的代码
  vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
    const script = nodes[0] as HTMLScriptElement;
    const name = /plugin-pages\/([a-z]+?)0*\/client\.js/.exec(script.src)?.[1] ?? '';
    const run = code[name];
    queueMicrotask(() => {
      if (run === undefined) return void script.dispatchEvent(new Event('error'));
      (window as unknown as Ctx).__ModuleLoader__.load({
        id: name,
        factory: () => ({
          inject: ['slots', 'sidebarRightTabs', 'remote', 'layout', 'knowwork'],
          apply: run,
        }),
      });
      script.dispatchEvent(new Event('load'));
    });
  });
});
afterEach(async () => {
  await act(() => showPluginPages([]));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sync = (...listed: Listed[]) => act(() => showPluginPages(listed));

describe('插件页面', () => {
  it('从业务服务的列表到左栏入口、整页：点开看得到，调后端按插件编号走业务服务，后端报的错照原话', async () => {
    code['desk'] = desk;
    const api = routeFetch({
      'GET /api/workspaces/default/menu': jsonResponse({ items: null }),
      'GET /api/workspaces/default/plugin-pages': jsonResponse({ plugins: [DESK] }),
      'POST /api/workspaces/default/plugin-pages/pi_desk/call': (call) =>
        (call.body as { method: string }).method === 'list'
          ? jsonResponse({ value: '三份合同' })
          : jsonResponse({ error: '这一条已经批过了' }),
    });
    renderWithApp(
      <>
        <PluginPagesHost />
        <SidebarMenu collapsed={false} />
      </>,
      {
        path: '/x',
        route: '/x',
        extraRoutes: {
          '/p/:id': (
            <>
              <PluginPagesHost />
              <PluginPage />
            </>
          ),
          '/chat': <p>新对话页</p>,
        },
      },
    );
    await userEvent.click(await screen.findByRole('link', { name: '工作台' }, { timeout: 10_000 }));
    await userEvent.click(await screen.findByRole('button', { name: '取数' }));
    expect(await screen.findByRole('heading', { name: '三份合同' })).toBeInTheDocument();
    expect(api.find('POST', '/api/workspaces/default/plugin-pages/pi_desk/call')[0]?.body).toEqual({
      method: 'list',
      args: ['待审批'],
    });
    await userEvent.click(screen.getByRole('button', { name: '同意' }));
    expect(await screen.findByRole('heading', { name: '这一条已经批过了' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '问智能体' }));
    expect(await screen.findByText('新对话页')).toBeInTheDocument();
  });

  it('智能体在对话里用完插件关心的工具，页面收到一次通知；别的工具、历史里早做完的不算', async () => {
    code['desk'] = desk;
    await sync(DESK);
    const { Place } = usePluginPages.getState();
    const done = (...names: string[]) =>
      ({
        runOrder: ['r1'],
        runs: { r1: { steps: names.map((name) => ({ name, status: 'done' })) } },
      }) as unknown as ChatState;
    function Conversation({ state }: { readonly state: ChatState }) {
      useToolDoneNotice(state);
      return Place ? <Place slot="main" entryKey="desk" /> : null;
    }
    const { rerender } = render(<Conversation state={done('desk_add')} />);
    expect(await screen.findByText('通知 0 次')).toBeInTheDocument();
    rerender(<Conversation state={done('desk_add', 'other')} />);
    expect(screen.getByText('通知 0 次')).toBeInTheDocument();
    rerender(<Conversation state={done('desk_add', 'other', 'desk_add')} />);
    expect(await screen.findByText('通知 1 次')).toBeInTheDocument();
  });

  it('只在这台电脑上跑的：桌面端才列，调后端经桌面端、不去业务服务', async () => {
    const run = vi.fn(async () => ({ value: '本机的合同' }));
    let here = true;
    register('plugins.add', {
      usable: () => here,
      sync: async () => undefined,
      call: run,
      create: { to: '/chat', state: {} },
      edit: () => ({ to: '/chat', state: {} }),
    });
    code['desk'] = desk;
    const api = routeFetch({
      'GET /api/workspaces/default/plugin-pages': ({ query }) =>
        jsonResponse({ plugins: query.get('device') === 'true' ? [{ ...DESK, on_device: true }] : [] }),
    });
    renderWithApp(
      <>
        <PluginPagesHost />
        <PluginPage />
      </>,
      { path: '/p/:id', route: '/p/desk' },
    );
    await userEvent.click(await screen.findByRole('button', { name: '取数' }, { timeout: 10_000 }));
    expect(await screen.findByRole('heading', { name: '本机的合同' })).toBeInTheDocument();
    expect(run).toHaveBeenCalledWith('desk', 'list', ['待审批']);
    expect(api.calls.every((call) => call.method === 'GET')).toBe(true);
    here = false;
  });

  it('对话右侧：插件登记的标签由插件画，拿得到这段对话和标签信息', async () => {
    code['desk'] = desk;
    await sync(DESK);
    renderWithApp(<WorkspacePane conversationId="pp-1" hasFiles onPresentation={() => undefined} />);
    surfaceOf('pp-1');
    act(() => void controller.openTabIn('pp-1' as never, 'desk'));
    expect(await screen.findByText('右侧 pp-1 desk')).toBeInTheDocument();
  });

  it('一个插件的页面出错，别的照常；停用的马上没有，地址还开着时说清楚', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    code['desk'] = desk;
    code['bad'] = panel('bad', '坏的', () => {
      throw new Error('写错了');
    });
    code['broken'] = () => {
      throw new Error('起不来');
    };
    await sync(DESK, page('bad'), page('broken', { title: '起不来的' }));
    expect(usePluginPages.getState().mains).toEqual(['desk', 'bad']);
    expect(usePluginPages.getState().failures).toEqual([
      { title: '起不来的', reason: expect.stringContaining('没能运行') as unknown },
    ]);
    const bad = renderWithApp(<PluginPage />, { path: '/p/:id', route: '/p/bad' });
    await waitFor(() => expect(bad.container.querySelector('[data-slot-error]')).not.toBeNull());
    bad.unmount();
    renderWithApp(<PluginPage />, { path: '/p/:id', route: '/p/desk' });
    expect(await screen.findByRole('button', { name: '取数' })).toBeInTheDocument();
    await sync(page('bad'));
    expect(await screen.findByText('这个页面现在打不开')).toBeInTheDocument();
    expect(usePluginPages.getState().menus.map((menu) => menu.id)).toEqual(['bad']);
  });

  it('换了空间、新空间的列表取不到：上一个空间的插件页撤掉', async () => {
    code['desk'] = desk;
    await sync(DESK);
    expect(usePluginPages.getState().mains).toEqual(['desk']);
    routeFetch({ 'GET /api/workspaces/default/plugin-pages': jsonResponse({ detail: '忙' }, 503) });
    renderWithApp(<PluginPagesHost />);
    await waitFor(() => expect(usePluginPages.getState().mains).toEqual([]));
  });

  it('侧栏菜单设置提示未通过云端试装的插件不能显示在网页左栏', async () => {
    code['desk'] = desk;
    routeFetch({
      'GET /api/workspaces/default/menu': jsonResponse({ items: null }),
      'GET /api/workspaces/default/plugin-pages': jsonResponse({ plugins: [{ ...DESK, on_device: true }] }),
    });
    renderWithApp(<SidebarMenuPage />);
    expect(await screen.findByText(/网页端不可用，请在插件管理中查看试装和适用范围/)).toBeInTheDocument();
  });

  it('侧栏菜单设置：自己没装的插件也能排；离开以后左栏还是只有自己的', async () => {
    code['desk'] = desk;
    const api = routeFetch({
      'GET /api/workspaces/default/menu': jsonResponse({ items: null }),
      'GET /api/workspaces/default/plugin-pages': (call) =>
        jsonResponse({ plugins: call.query.get('shelf') === 'true' ? [DESK] : [] }),
    });
    const view = renderWithApp(<SidebarMenuPage />);
    expect(
      await screen.findByRole('button', { name: '工作台：操作' }, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(api.find('GET', '/api/workspaces/default/plugin-pages')).toHaveLength(1);
    view.unmount();
    await waitFor(() => expect(usePluginPages.getState().menus).toEqual([]));
  });

  it('侧栏菜单设置：插件还没加载完就离开，加载完也不留在左栏里', async () => {
    const loaded = vi.fn(desk);
    code['desk'] = loaded;
    const api = routeFetch({
      'GET /api/workspaces/default/menu': jsonResponse({ items: null }),
      'GET /api/workspaces/default/plugin-pages': (call) =>
        jsonResponse({ plugins: call.query.get('shelf') === 'true' ? [DESK] : [] }),
    });
    // 运行环境还没起来，页面代码也压着不给
    usePluginPages.setState({ Place: undefined });
    const append = vi.spyOn(document.head, 'append');
    const deliver = append.getMockImplementation()!;
    let arrive: (() => void) | undefined;
    append.mockImplementationOnce((...nodes) => {
      arrive = () => deliver.apply(document.head, nodes);
    });
    const view = renderWithApp(<SidebarMenuPage />);
    await waitFor(() => expect(arrive).toBeDefined());
    view.unmount();
    renderWithApp(<PluginPagesHost />);
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    await waitFor(() => expect(api.find('GET', '/api/workspaces/default/plugin-pages')).toHaveLength(2));
    await settle();
    arrive?.();
    await waitFor(() => expect(loaded).toHaveBeenCalled());
    await settle();
    await waitFor(() => expect(usePluginPages.getState().menus).toEqual([]));
  });

  it('加载不了的先挑出来：缺组件、后端服务名重复；开着样式隔离', () => {
    const { load, refused } = pagesToLoad(
      [DESK, page('twin', { service: 'contractDesk' }), page('pro', { external: ['antd'] })],
      () => false,
    );
    expect(load).toEqual([DESK]);
    expect(refused.map(({ reason }) => reason)).toEqual([
      '后端的服务名「contractDesk」和「工作台」重复了',
      '缺少组件：antd',
    ]);
    expect(graphOf(load).entries[0]).toMatchObject({ id: 'desk', isolation: 'style' });
  });
});
