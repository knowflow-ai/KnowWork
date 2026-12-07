/**
 * 对话页里的插件界面：输入框「+」里的插件、回答下方「用到了…」那行的「打开」都打开右侧标签（和文件标签在同一条上）；
 * 标签条上的「全屏」、界面自己要全屏都铺满窗口；界面经沙箱代理发来的 tools/call 交给业务服务、回答送回 iframe；
 * 只认自己放出去的 iframe 的消息；网页嵌入页没有插件界面。
 * 旧写法（HTML 文件、视图工具、对话卡片，清单里没有 app）不认。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { jsonResponse, renderWithApp } from '../../test/render';
import type { StreamHandlers } from '../../api/sse';
import type { WireEvent } from '../chat/events/types';
import { ev } from '../chat/events/fixtures';
import { EmbedModeContext, VISITOR } from '../embed/embedMode';
import { useFileTabsStore } from '../chat/hooks/fileTabs';

const streams: StreamHandlers[] = [];
vi.mock('../../api/sse', () => ({
  openEventStream: (_options: unknown, handlers: StreamHandlers) => {
    streams.push(handlers);
    return () => undefined;
  },
}));

const { default: ChatPage } = await import('../chat/ChatPage');

const BASE = '/api/workspaces/default';
const PLUGIN = {
  id: 'pi_1',
  name: '@kw-demo/desk',
  title: '合同审查台',
  version: '1.0.0',
  tools: ['desk_status', 'desk_confirm', 'desk_review'],
  ui: [
    { id: 'desk', title: '审查台', placement: 'panel', app: 'ui/desk.jsx' },
    {
      id: 'clause',
      title: '条款卡片',
      placement: 'conversation',
      view: 'desk_review',
      tools: ['desk_review'],
    },
  ],
};

const SOURCE =
  "import { Button } from 'antd';\nexport default function App() { return <Button>审查</Button>; }\n";
// 插件界面运行时：开发服务器上的地址（vite.config.ts 的 pluginRuntime），页面同源取来内联进沙箱
const RUNTIME_URL = '/@knowwork/plugin-runtime.js';
const RUNTIME = 'window.KnowWorkPluginRuntime = "</script>";';

type Call = { url: string; method?: string; body?: string };
let calls: Call[] = [];
let listing: unknown = { onDevice: false, plugins: [PLUGIN] };
// 「我的插件」里的同一个插件（新对话页的「+」按它列）：开着、试装通过、适用于云端
const UPLOAD = {
  id: 'pi_1',
  name: '@kw-demo/desk',
  title: '合同审查台',
  version: '1.0.0',
  scope: 'personal',
  targets: ['cloud'],
  status: 'ready',
  enabled: true,
  tools: PLUGIN.tools,
  ui: [PLUGIN.ui[0]],
};
let mine: unknown = { plugins: [UPLOAD], cloud_available: true };

beforeEach(() => {
  streams.length = 0;
  calls = [];
  listing = { onDevice: false, plugins: [PLUGIN] };
  mine = { plugins: [UPLOAD], cloud_available: true };
  // 窗口够宽：右边那栏并排放在对话旁边
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width'),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body as string | undefined });
      if (url === RUNTIME_URL)
        return new Response(RUNTIME, { headers: { 'Content-Type': 'application/javascript' } });
      if (/\/conversations\/[^/]+\/(plugin-uis\/)?warm$/.test(url))
        return new Response(null, { status: 202 });
      if (/\/conversations\/[^/]+\/plugin-uis$/.test(url)) return jsonResponse(listing);
      if (url === `${BASE}/me/plugins/uploads`) return jsonResponse(mine);
      if (url === `${BASE}/conversations` && init?.method === 'POST')
        return jsonResponse({ id: 'c9', title: '审查台' }, 201);
      if (url.startsWith(`${BASE}/plugin-uis/pi_1/`)) return jsonResponse({ app: SOURCE });
      if (url === `${BASE}/conversations/c1/plugin-tools`)
        return jsonResponse({
          content: [{ type: 'text', text: '{"pending":2}' }],
          isError: false,
          structuredContent: { pending: 2 },
        });
      if (url === `${BASE}/conversations/mention-options`)
        return jsonResponse({ bases: [], services: [], skills: [] });
      return jsonResponse({ messageId: 'm1' }, 202);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  useFileTabsStore.setState({ byConversation: {} });
});

const push = (event: WireEvent) => act(() => streams[streams.length - 1]?.onEvent(event));

function openPage() {
  renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
  act(() => streams[0]?.onStatus?.('connected'));
}

/** 假装是 iframe 里的沙箱代理发来的消息 */
function fromFrame(frame: HTMLIFrameElement, data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, source: frame.contentWindow }));
  });
}

/** 右侧打开的插件界面：按界面框找（右侧标签条上的标签也带同样的 title，名字截断时悬停看全名） */
const frameTitled = (title: string) =>
  waitFor(() => {
    const frame = document.querySelector(`iframe[title="${title}"]`);
    expect(frame).not.toBeNull();
    return frame!;
  });

/** 插件都在输入框 @ 里启动（原来在「+」里）：打 @ 加几个字，在菜单里选插件的这一项 */
async function pickPlugin(name: RegExp, typed = '@审查') {
  await userEvent.type(await screen.findByRole('textbox'), typed);
  const option = await within(await screen.findByRole('listbox', { name: '@ 点名' })).findByRole('option', {
    name,
  });
  await userEvent.click(option);
  return option;
}

describe('对话页里的插件界面', () => {
  it('输入框 @ 里的插件打开右侧标签；界面调操作交给业务服务、回答送回 iframe；别处来的消息不理', async () => {
    openPage();
    await pickPlugin(/插件 审查台/);
    // @ 的插件同时成了小标签：这一问优先用它的工具
    expect(screen.getByText('合同审查台')).toBeInTheDocument();
    const pane = await screen.findByRole('region', { name: '审查台' });
    expect(within(pane).getByRole('tab', { name: /审查台/ })).toBeInTheDocument();
    await waitFor(() => expect(pane.querySelector('iframe')).not.toBeNull());
    const frame = pane.querySelector('iframe')!;
    expect(frame.title).toBe('审查台');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-downloads');
    expect(frame.getAttribute('srcdoc')).toContain('sandbox-proxy-ready');

    const posted = vi.spyOn(frame.contentWindow!, 'postMessage');
    fromFrame(frame, { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} });
    expect(posted.mock.calls[0]?.[0]).toMatchObject({
      method: 'ui/notifications/sandbox-resource-ready',
      params: { sandbox: 'allow-scripts allow-forms allow-downloads', title: '审查台' },
    });
    // 里层文档：源码和运行时代码都当 JSON 放着（运行时由页面同源取来，沙箱自己不去下载）
    const html = (posted.mock.calls[0]?.[0] as { params: { html: string } }).params.html;
    expect(html).toContain(JSON.stringify(SOURCE).replace(/</g, '\\u003c'));
    expect(html).toContain(JSON.stringify(RUNTIME).replace(/</g, '\\u003c'));
    expect(html).not.toContain('<script src');
    // 共享宿主上不用另外备运行环境：打开界面不发预热
    expect(calls.some((c) => c.url.endsWith('/plugin-uis/warm'))).toBe(false);
    // 只认有 app 的界面：旧写法的对话卡片不出现在 @ 里；「+」只管添加文件
    expect(screen.queryByRole('button', { name: '添加文件或打开插件' })).not.toBeInTheDocument();
    const input = screen.getByRole('textbox');
    await userEvent.type(input, '@审查');
    expect(await screen.findByRole('option', { name: /插件 审查台/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /条款卡片/ })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.clear(input);
    fromFrame(frame, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'desk_confirm', arguments: { id: 'c1' } },
    });
    await waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: unknown }).id === 7)).toBe(true));
    const reply = posted.mock.calls.find(([m]) => (m as { id?: unknown }).id === 7)?.[0];
    expect(reply).toMatchObject({ result: { structuredContent: { pending: 2 }, isError: false } });
    const sent = calls.filter((c) => c.url.endsWith('/plugin-tools'));
    expect(sent.map((c) => JSON.parse(String(c.body)))).toEqual([
      { pluginId: 'pi_1', tool: 'desk_confirm', arguments: { id: 'c1' } },
    ]);

    // 清单外的工具在页面这边就拦下，不发请求
    fromFrame(frame, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'bash', arguments: {} },
    });
    await waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: unknown }).id === 8)).toBe(true));
    expect(posted.mock.calls.find(([m]) => (m as { id?: unknown }).id === 8)?.[0]).toMatchObject({
      error: { code: -32000 },
    });
    // 不是这个 iframe 发来的不理
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'desk_confirm' } },
      }),
    );
    expect(calls.filter((c) => c.url.endsWith('/plugin-tools'))).toHaveLength(1);
  });

  it('同名装回去版本号没变、包换了：开着的界面重新取源码、整个重建，不用刷新页面', async () => {
    listing = { onDevice: false, plugins: [{ ...PLUGIN, digest: 'a'.repeat(64) }] };
    openPage();
    await pickPlugin(/插件 审查台/);
    const pane = await screen.findByRole('region', { name: '审查台' });
    await waitFor(() => expect(pane.querySelector('iframe')).not.toBeNull());
    const first = pane.querySelector('iframe')!;
    const fetched = () => calls.filter((c) => c.url === `${BASE}/plugin-uis/pi_1/desk`).length;
    expect(fetched()).toBe(1);
    // 创造模式里改完装回去：版本号还是 1.0.0，包的摘要变了；这一轮结束页面重新取清单
    listing = { onDevice: false, plugins: [{ ...PLUGIN, digest: 'b'.repeat(64) }] };
    push(ev.runStarted(1));
    push(ev.runCompleted(2));
    await waitFor(() => expect(fetched()).toBe(2));
    await waitFor(() => expect(pane.querySelector('iframe')).not.toBe(first));
  });

  it('标签条上的「全屏」把同一个界面铺满窗口（不另开一份、不重新加载）；Esc 退出；界面自己要全屏也行', async () => {
    openPage();
    await pickPlugin(/插件 审查台/);
    const pane = await screen.findByRole('region', { name: '审查台' });
    await waitFor(() => expect(pane.querySelector('iframe')).not.toBeNull());
    const frame = pane.querySelector('iframe')!;
    const posted = vi.spyOn(frame.contentWindow!, 'postMessage');
    fromFrame(frame, { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });

    await userEvent.click(within(pane).getByRole('button', { name: '全屏' }));
    const full = await screen.findByRole('dialog', { name: '合同审查台' });
    expect(full.querySelector('iframe')).toBe(frame);
    expect(document.querySelectorAll('iframe')).toHaveLength(1);
    // 显示方式变了告诉界面（界面按它换排版）
    await waitFor(() =>
      expect(
        posted.mock.calls.some(
          ([m]) =>
            (m as { method?: string }).method === 'ui/notifications/host-context-changed' &&
            (m as { params: { displayMode?: string } }).params.displayMode === 'fullscreen',
        ),
      ).toBe(true),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '合同审查台' })).not.toBeInTheDocument());
    expect(pane.querySelector('iframe')).toBe(frame);
    expect(screen.getByRole('region', { name: '审查台' })).toBeInTheDocument(); // Esc 只退全屏，标签还在

    // 界面自己要全屏（ui/request-display-mode）：页面铺满，回实际的显示方式
    fromFrame(frame, {
      jsonrpc: '2.0',
      id: 3,
      method: 'ui/request-display-mode',
      params: { mode: 'fullscreen' },
    });
    expect(await screen.findByRole('dialog', { name: '合同审查台' })).toBeInTheDocument();
    await waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: unknown }).id === 3)).toBe(true));
    expect(posted.mock.calls.find(([m]) => (m as { id?: unknown }).id === 3)?.[0]).toMatchObject({
      result: { mode: 'fullscreen' },
    });
    await userEvent.click(screen.getByRole('button', { name: '退出全屏' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(pane.querySelector('iframe')).toBe(frame);
  });

  it('运行时一个页面只取一次：关掉标签再打开、换个界面都不再下载', async () => {
    openPage();
    await pickPlugin(/插件 审查台/);
    const pane = await screen.findByRole('region', { name: '审查台' });
    await waitFor(() => expect(pane.querySelector('iframe')).not.toBeNull());
    await userEvent.click(within(pane).getByRole('button', { name: '关闭 审查台' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: '审查台' })).not.toBeInTheDocument());
    await pickPlugin(/插件 审查台/);
    const again = await screen.findByRole('region', { name: '审查台' });
    await waitFor(() => expect(again.querySelector('iframe')).not.toBeNull());
    expect(calls.filter((c) => c.url === RUNTIME_URL)).toHaveLength(1);
  });

  it('新对话页的 @ 也列出能用的插件界面：选了就建一段对话、预热，进去在右边打开，输入框里打的字带过去', async () => {
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    await userEvent.type(await screen.findByRole('textbox'), '帮我看下这份');
    const item = await pickPlugin(/插件 审查台/, ' @审查');
    expect(item.querySelector('svg')).not.toBeNull(); // 插件项前面有插件图标
    expect(await frameTitled('审查台')).toBeInTheDocument();
    const created = calls.find((c) => c.url === `${BASE}/conversations` && c.method === 'POST');
    expect(JSON.parse(String(created?.body))).toMatchObject({ title: '审查台' });
    // 预热：宿主上先按这个人的插件开好会话
    expect(calls.some((c) => c.url === `${BASE}/conversations/c9/warm` && c.method === 'POST')).toBe(true);
    // 只建对话、不发第一句；打的字留在输入框里
    expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(false);
    expect(screen.getByRole('textbox')).toHaveValue('帮我看下这份 ');
  });

  it('新对话页：没有能在云端打开的插件界面时「+」就是添加文件', async () => {
    mine = { plugins: [{ ...UPLOAD, enabled: false }], cloud_available: true };
    renderWithApp(<ChatPage />, { route: '/chat', path: '/chat' });
    await waitFor(() => expect(calls.some((c) => c.url === `${BASE}/me/plugins/uploads`)).toBe(true));
    expect(screen.getByRole('button', { name: '添加文件' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '添加文件或打开插件' })).not.toBeInTheDocument();
  });

  it('这一轮用到了带右侧界面的插件：回答下方写一行「用到了」，点「打开」在右侧打开；没有插件时「+」就是添加文件', async () => {
    openPage();
    push(ev.runStarted(1));
    push(ev.toolStarted(2, 'call_a', 'desk_status', '{}'));
    push(ev.toolCompleted(3, 'call_a', '{}'));
    push(ev.message(4, '查好了。'));
    push(ev.runCompleted(5));
    const line = (await screen.findByText('用到了「合同审查台」')).closest('p')!;
    await userEvent.click(within(line).getByRole('button', { name: '打开' }));
    expect(await frameTitled('审查台')).toBeInTheDocument();
  });

  it('插件页的「打开」带过来的：进对话就在右侧打开那个界面', async () => {
    renderWithApp(<ChatPage />, {
      route: '/chat/c1',
      path: '/chat/:conversationId',
      state: { source: 'server', openPlugin: { plugin: 'pi_1', ui: 'desk' } },
    });
    act(() => streams[0]?.onStatus?.('connected'));
    expect(await frameTitled('审查台')).toBeInTheDocument();
  });

  it('对话里没有带界面的插件：「+」照旧直接添加文件', async () => {
    listing = { onDevice: false, plugins: [] };
    openPage();
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/plugin-uis'))).toBe(true));
    expect(screen.getByRole('button', { name: '添加文件' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '添加文件或打开插件' })).not.toBeInTheDocument();
  });

  it('网页嵌入页没有插件界面：不去问业务服务', async () => {
    renderWithApp(
      <EmbedModeContext.Provider value={VISITOR}>
        <ChatPage />
      </EmbedModeContext.Provider>,
      { route: '/chat/c1', path: '/chat/:conversationId' },
    );
    act(() => streams[0]?.onStatus?.('connected'));
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: '添加文件或打开插件' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/plugin-uis'))).toBe(false);
  });
});
