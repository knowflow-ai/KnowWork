import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent, { pickOption } from '../../test/user';
import { renderWithApp, jsonResponse } from '../../test/render';
import { ev, wire } from './events/fixtures';
import type { StreamHandlers } from '../../api/sse';
import type { WireEvent } from './events/types';
import { useAnswerMode } from '../../stores/answerMode';
import { useReplyLanguage } from '../../stores/replyLanguage';
import { browserTimeZone } from '../../api/conversations';

/** 发消息的请求体原文：浏览器时区跟在 language 后面（sendMessage 的字段顺序），时区按跑测试的机器取。 */
function sentBody({ text, mode, language, ...rest }: Record<string, unknown>): string {
  const zone = browserTimeZone();
  return JSON.stringify({ text, mode, language, ...(zone ? { time_zone: zone } : {}), ...rest });
}

const streams: StreamHandlers[] = [];
vi.mock('../../api/sse', () => ({
  openEventStream: (_options: unknown, handlers: StreamHandlers) => {
    streams.push(handlers);
    return () => undefined;
  },
}));

// 延迟导入，确保拿到被替换的事件流
const { default: ChatPage } = await import('./ChatPage');

type Call = { url: string; method?: string; body?: string | FormData };
let calls: Call[] = [];
let createdPreset = '';
/** 输入框暂存附件的地址（还没有会话也能传） */
const STAGE = '/api/workspaces/default/attachments';
/** 附件上传的应答；测试里按需改成有失败的。 */
let uploadReply: unknown = { items: [], failures: [] };
/** 查附件状态的应答（等解析时轮询它）。 */
let listReply: unknown = { items: [] };

beforeEach(() => {
  streams.length = 0;
  calls = [];
  createdPreset = '';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body as string | FormData | undefined });
      if (url === '/api/workspaces/default/conversations' && init?.method === 'POST')
        return jsonResponse({ id: 'c-new', title: 't', preset: createdPreset }, 201);
      if (url === STAGE && init?.method === 'POST') return jsonResponse(uploadReply);
      if (url.startsWith(`${STAGE}?`)) return jsonResponse(listReply);
      if (url.startsWith(`${STAGE}/`) && init?.method === 'DELETE')
        return new Response(null, { status: 204 });
      if (url === '/api/workspaces/default/conversations/mention-options')
        return jsonResponse(MENTION_OPTIONS);
      if (url === '/api/workspaces/default/me/plugins') return jsonResponse(MY_PLUGINS);
      if (url === '/api/workspaces/default/conversations/c-new/commands' && init?.method === 'POST')
        return jsonResponse({ command_id: 'cmd-1', kind: 'success', text: 'Goal set' });
      return jsonResponse({ messageId: 'm1' }, 202);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  uploadReply = { items: [], failures: [] };
  listReply = { items: [] };
  window.localStorage.clear();
  useReplyLanguage.setState({ language: 'zh' });
  useAnswerMode.setState({ mode: 'agent' });
});

const MENTION_OPTIONS = {
  bases: [
    {
      id: 'builtin.kb1',
      name: '报销制度',
      description: '',
      source: '扩展知识库',
      path: ['财务'],
      tags: [],
      pinnable: true,
    },
    {
      id: 'builtin.kb2',
      name: '预算库',
      description: '',
      source: '扩展知识库',
      path: ['财务'],
      tags: [],
      pinnable: true,
    },
  ],
  services: [],
  skills: [],
};

/** 自己开着的预置插件（带 / 命令）：新对话页的 / 菜单按它列命令 */
const MY_PLUGINS = {
  plugins: [
    {
      key: 'goal',
      name: '长任务目标',
      description: '',
      source: 'builtin',
      enabled: true,
      locked: true,
      commands: [
        {
          name: 'goal',
          description: 'Set or view the goal for a long-running task',
          hint: '[<objective>|clear|edit <objective>|pause|resume]',
          definition_id: '@deepseek-ai/dsh-command-goal',
        },
      ],
    },
  ],
};

const push = (event: WireEvent) => act(() => streams[streams.length - 1]?.onEvent(event));

describe('ChatPage', () => {
  it('新对话：创建会话、发送消息，带着这条消息进入会话页', async () => {
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    expect(screen.getByText('有什么可以帮你？')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), '帮我写周报');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(streams).toHaveLength(1)); // 进了会话页、打开了事件流
    expect(
      calls
        .map((c) => c.url)
        // 后台自动拉的（产物、@ 候选、每轮的赞踩、可选的回答方式、对话的范围、这段对话的插件、新对话页 @ 要列的我的插件、
        // 可选的模型、输入框上面「别的对话在等你」读的会话列表、看着的对话标已读）不算
        .filter(
          (url) =>
            !/\/(artifacts|mention-options|feedback|answer-modes|scope|conversations\/[^/]+\/plugins|me\/plugins\/uploads|read)$/.test(
              url,
            ) &&
            !url.includes('/chat-models') &&
            !url.includes('/conversations?'),
        ),
    ).toEqual([
      '/api/workspaces/default/conversations',
      '/api/workspaces/default/conversations/c-new/messages',
    ]);
    expect(screen.getByText('帮我写周报')).toBeInTheDocument();
  });

  it('新对话页的 /：列出开着的插件带的命令；回车先建对话、再执行命令（不发第一句），然后进会话页', async () => {
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    const box = screen.getByRole('textbox');
    await userEvent.type(box, '/go');
    const menu = await screen.findByRole('listbox', { name: '/ 技能与命令' });
    await userEvent.click(await within(menu).findByRole('option', { name: '命令 /goal' }));
    await userEvent.type(box, '把三季度合同核对完');
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(streams).toHaveLength(1)); // 进了会话页、打开了事件流
    const posted = calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body]);
    expect(posted[0]?.[0]).toBe('/api/workspaces/default/conversations');
    expect(posted[1]).toEqual([
      '/api/workspaces/default/conversations/c-new/commands',
      JSON.stringify({ line: '/goal 把三季度合同核对完' }),
    ]);
    expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(false);
  });

  it('从别的页面带着回答方式和 @ 进新对话（例如数据源页「去问」）：换成那种回答方式，@ 摆在输入框里', async () => {
    const source = { type: 'extension', kind: 'data_source', label: '数据源', id: 'p1', name: '销售库' };
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      state: { answerMode: 'analytics', mentions: [source] },
    });
    const chips = screen.getByRole('list', { name: '这一问 @ 点名的内容' });
    expect(within(chips).getByText('销售库')).toBeInTheDocument();
    expect(within(chips).getByText('数据源')).toBeInTheDocument();
    expect(useAnswerMode.getState().mode).toBe('analytics');
  });

  it('进会话页第一次连接时不先插一行「正在连接…」（发完第一句进来消息不会被顶下去），超过 1 秒还没连上才写；中途断了马上写', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
      await waitFor(() => expect(streams).toHaveLength(1));
      expect(screen.queryByText('正在连接…')).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1000));
      const notice = screen.getByText('正在连接…');
      // 浮在消息区顶上、不占位置：出现、消失都不挪动下面的消息
      expect(notice.closest('.kw-connection-float')).not.toBeNull();
      act(() => streams[0]?.onStatus?.('connected'));
      expect(screen.queryByText('正在连接…')).not.toBeInTheDocument();
      act(() => streams[0]?.onStatus?.('reconnecting', '网络断了'));
      expect(screen.getByText('连接中断，正在重连…')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('回答语言：用户选了 English，之后的消息都带 en', async () => {
    act(() => useReplyLanguage.getState().setLanguage('en'));
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    await userEvent.type(screen.getByRole('textbox'), 'Zleap-AI/SAG-Wiki');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/messages'))?.body).toBe(
        sentBody({ text: 'Zleap-AI/SAG-Wiki', mode: 'followup', language: 'en', answer_mode: 'agent' }),
      ),
    );
  });

  it('回答方式：在输入框左上角选快速问答，之后的消息都带 quick', async () => {
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    await pickOption(document.body, '回答方式', /快速问答/);
    await userEvent.type(screen.getByRole('textbox'), '报销标准是多少');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/messages'))?.body).toBe(
        sentBody({ text: '报销标准是多少', mode: 'followup', language: 'zh', answer_mode: 'quick' }),
      ),
    );
  });

  it('附件：一选文件就传上去暂存，发消息时带上附件 id；消息上方显示文件', async () => {
    uploadReply = {
      items: [{ id: 'att_1', filename: '合同.docx', size: 9, status: 'staged' }],
      failures: [],
    };
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    fireEvent.change(screen.getByLabelText('选择文件'), {
      target: { files: [new File(['合同正文'], '合同.docx')] },
    });
    await waitFor(() => expect(calls.some((c) => c.url === STAGE && c.method === 'POST')).toBe(true));
    const upload = calls.find((c) => c.url === STAGE);
    expect((upload?.body as FormData).getAll('files').map((f) => (f as File).name)).toEqual(['合同.docx']);
    await userEvent.type(screen.getByRole('textbox'), '改一下付款条款');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/messages'))?.body).toBe(
        sentBody({
          text: '改一下付款条款',
          mode: 'followup',
          language: 'zh',
          answer_mode: 'agent',
          attachments: ['att_1'],
        }),
      ),
    );
    expect(calls.some((c) => c.url.includes('/conversations/c1/attachments'))).toBe(false);
    expect(
      within(screen.getByRole('list', { name: '这条消息带的附件' })).getByText('合同.docx'),
    ).toBeInTheDocument();
  });

  it('新对话：还没有会话时就传上去，发首条时才建会话、带上附件 id', async () => {
    uploadReply = { items: [{ id: 'att_9', filename: '年报.pdf', size: 9, status: 'staged' }], failures: [] };
    renderWithApp(<ChatPage />, { route: '/chat', path: '/chat' });
    fireEvent.change(screen.getByLabelText('选择文件'), {
      target: { files: [new File(['%PDF-'], '年报.pdf')] },
    });
    await waitFor(() => expect(calls.some((c) => c.url === STAGE)).toBe(true));
    expect(calls.some((c) => c.url === '/api/workspaces/default/conversations')).toBe(false);
    await userEvent.type(screen.getByRole('textbox'), '总结一下');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() =>
      expect(
        JSON.parse(String(calls.find((c) => c.url.endsWith('/c-new/messages'))?.body)).attachments,
      ).toEqual(['att_9']),
    );
  });

  it('加附件时预热对话；发出去马上清空输入框、显示「思考中」，不等发送接口；发送失败把文字和附件放回输入框', async () => {
    uploadReply = {
      items: [{ id: 'att_1', filename: '合同.docx', size: 9, status: 'staged' }],
      failures: [],
    };
    const original = globalThis.fetch;
    let reply: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (!url.endsWith('/messages')) return original(url, init);
        calls.push({ url, method: init?.method, body: init?.body as string | undefined });
        return new Promise<Response>((resolve) => {
          reply = resolve;
        });
      }),
    );
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    fireEvent.change(screen.getByLabelText('选择文件'), {
      target: { files: [new File(['合同正文'], '合同.docx')] },
    });
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/workspaces/default/conversations/c1/warm')).toBe(true),
    );
    await waitFor(() => expect(calls.some((c) => c.url === STAGE && c.method === 'POST')).toBe(true));
    await userEvent.type(screen.getByRole('textbox'), '改一下付款条款');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(true));
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.getByText('思考中')).toBeInTheDocument();
    expect(screen.getByText('改一下付款条款')).toBeInTheDocument();
    await act(async () => reply(jsonResponse({ detail: '沙箱暂时不可用' }, 503)));
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('改一下付款条款'));
    expect(screen.queryByText('思考中')).not.toBeInTheDocument();
    expect(screen.getByText('合同.docx')).toBeInTheDocument();
  });

  it('一轮还在跑时发的消息排着队，点停止后留在排队栏里：不显示「思考中」，点「继续发送队列」接着发', async () => {
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    push(ev.runStarted(1, 5));
    await userEvent.type(screen.getByRole('textbox'), '只看线上渠道');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/c1/messages'))).toBe(true));
    push(
      wire({
        id: '2',
        type: 'item.updated',
        run: null,
        item: 'queue',
        kind: 'queue',
        data: { items: [{ id: 'm1', text: '只看线上渠道' }] },
      }),
    );
    push(ev.runCancelled(3, 5));
    const resume = await screen.findByRole('button', { name: '继续发送队列' });
    expect(screen.getAllByText('只看线上渠道')).toHaveLength(1);
    expect(screen.queryByText('思考中')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    await userEvent.click(resume);
    await waitFor(() =>
      expect(calls.some((c) => c.url.endsWith('/c1/queue/resume') && c.method === 'POST')).toBe(true),
    );
  });

  it('排着队的消息被宿主取消了（会话重开、内部停止）：气泡和「思考中」都去掉，原文放回输入框', async () => {
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    push(ev.runStarted(1, 5));
    await userEvent.type(screen.getByRole('textbox'), '2025 年整体良率走势');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/c1/messages'))).toBe(true));
    expect(await screen.findByText('2025 年整体良率走势')).toBeInTheDocument();
    push(ev.discarded(2, 'm1'));
    push(ev.runCancelled(3, 5));
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('2025 年整体良率走势'));
    expect(screen.queryByText('思考中')).not.toBeInTheDocument();
    expect(screen.queryByText('2025 年整体良率走势', { ignore: 'textarea' })).not.toBeInTheDocument(); // 气泡去掉了
    expect(screen.getByText(/没有发出去，已放回输入框/)).toBeInTheDocument();
  });

  it.each([
    ['插话发送', '/c1/queue/m1/steer'],
    ['删除排队消息', '/c1/queue/m1'],
  ])(
    '排队栏里点「%s」：官方删掉排着的那条也记成取消，但这是自己点的，不放回输入框、不提示',
    async (button, path) => {
      renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
      act(() => streams[0]?.onStatus?.('connected'));
      push(ev.runStarted(1, 5));
      await userEvent.type(screen.getByRole('textbox'), '只看线上渠道');
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      await waitFor(() => expect(calls.some((c) => c.url.endsWith('/c1/messages'))).toBe(true));
      push(
        wire({
          id: '2',
          type: 'item.updated',
          run: null,
          item: 'queue',
          kind: 'queue',
          data: { items: [{ id: 'm1', text: '只看线上渠道' }] },
        }),
      );
      await userEvent.click(await screen.findByRole('button', { name: button }));
      await waitFor(() => expect(calls.some((c) => c.url.endsWith(path))).toBe(true));
      push(ev.discarded(3, 'm1'));
      push(
        wire({ id: '4', type: 'item.updated', run: null, item: 'queue', kind: 'queue', data: { items: [] } }),
      );
      await waitFor(() => expect(screen.queryByRole('button', { name: button })).not.toBeInTheDocument());
      expect(screen.getByRole('textbox')).toHaveValue('');
      expect(screen.queryByText(/没有发出去，已放回输入框/)).not.toBeInTheDocument();
    },
  );

  it('新对话：按了发送马上换成这条消息和「思考中」，不等建会话；建好进会话页', async () => {
    const original = globalThis.fetch;
    let created: () => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) =>
        url === '/api/workspaces/default/conversations' && init?.method === 'POST'
          ? new Promise<Response>((resolve) => {
              created = () => resolve(jsonResponse({ id: 'c-new', title: 't' }, 201));
            })
          : original(url, init),
      ),
    );
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    await userEvent.type(screen.getByRole('textbox'), '帮我写周报');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(await screen.findByText('思考中')).toBeInTheDocument();
    expect(screen.getByText('帮我写周报')).toBeInTheDocument();
    expect(screen.queryByText('有什么可以帮你？')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    act(() => created());
    await waitFor(() => expect(streams).toHaveLength(1)); // 进了会话页、打开了事件流
    expect(screen.getByText('帮我写周报')).toBeInTheDocument();
  });

  it('新对话建不成：换回欢迎页，刚才的话放回输入框', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) =>
        url === '/api/workspaces/default/conversations' && init?.method === 'POST'
          ? Promise.resolve(jsonResponse({ detail: '宿主暂时不可用' }, 503))
          : original(url, init),
      ),
    );
    renderWithApp(<ChatPage />, { route: '/chat', path: '/chat' });
    await userEvent.type(screen.getByRole('textbox'), '帮我写周报');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('帮我写周报'));
    expect(screen.getByText('有什么可以帮你？')).toBeInTheDocument();
    expect(screen.queryByText('思考中')).not.toBeInTheDocument();
  });

  it('附件还在解析：点了发送先等着，卡片上显示解析中，解析完自动发出去', async () => {
    const pdf = { id: 'att_1', filename: '年报.pdf', size: 9, status: 'staged', parseStatus: 'parsing' };
    uploadReply = { items: [pdf], failures: [] };
    listReply = { items: [pdf] };
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    fireEvent.change(screen.getByLabelText('选择文件'), {
      target: { files: [new File(['%PDF-'], '年报.pdf')] },
    });
    const draft = await screen.findByRole('list', { name: '待发送的附件' });
    expect(await within(draft).findByText('解析中')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), '总结一下');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(await screen.findByText('解析完自动发送')).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(false);
    listReply = { items: [{ ...pdf, parseStatus: 'ready' }] };
    await waitFor(
      () =>
        expect(calls.find((c) => c.url.endsWith('/messages'))?.body).toBe(
          sentBody({
            text: '总结一下',
            mode: 'followup',
            language: 'zh',
            answer_mode: 'agent',
            attachments: ['att_1'],
          }),
        ),
      { timeout: 4000 },
    );
    expect(calls.find((c) => c.url.startsWith(`${STAGE}?`))?.url).toBe(`${STAGE}?ids=att_1`);
  });

  it('长文档解析完还在生成导读：卡片上显示做到第几段，点了发送等导读做完再发', async () => {
    const pdf = {
      id: 'att_1',
      filename: '年报.pdf',
      size: 9,
      status: 'staged',
      parseStatus: 'ready',
      digestStatus: 'digesting',
      digestDone: 3,
      digestTotal: 10,
    };
    uploadReply = { items: [pdf], failures: [] };
    listReply = { items: [pdf] };
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    fireEvent.change(screen.getByLabelText('选择文件'), {
      target: { files: [new File(['%PDF-'], '年报.pdf')] },
    });
    const draft = await screen.findByRole('list', { name: '待发送的附件' });
    expect(await within(draft).findByText('生成导读 3/10')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), '总结全文');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(await screen.findByText('导读生成完自动发送')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '不等了，直接发送' })).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(false);
    listReply = { items: [{ ...pdf, digestStatus: 'ready', digestDone: 10 }] };
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(true), {
      timeout: 4000,
    });
  });

  it('解析太久可以不等：点「直接发送」马上发出去', async () => {
    const pdf = { id: 'att_1', filename: '年报.pdf', size: 9, status: 'staged', parseStatus: 'parsing' };
    uploadReply = { items: [pdf], failures: [] };
    listReply = { items: [pdf] };
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    fireEvent.change(screen.getByLabelText('选择文件'), {
      target: { files: [new File(['%PDF-'], '年报.pdf')] },
    });
    await userEvent.type(screen.getByRole('textbox'), '总结一下');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await userEvent.click(await screen.findByRole('button', { name: '不等了，直接发送' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(true));
  });

  it('传不上去的文件马上提示原因、从输入框里去掉；移除的附件服务端那份也删', async () => {
    uploadReply = {
      items: [],
      failures: [{ filename: 'a.exe', code: 'unsupported_format', message: '不支持这种文件' }],
    };
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    fireEvent.change(screen.getByLabelText('选择文件'), { target: { files: [new File(['MZ'], 'a.exe')] } });
    expect(await screen.findByText(/a\.exe：不支持这种文件/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('list', { name: '待发送的附件' })).not.toBeInTheDocument());
    uploadReply = { items: [{ id: 'att_2', filename: 'b.txt', size: 1, status: 'staged' }], failures: [] };
    fireEvent.change(screen.getByLabelText('选择文件'), { target: { files: [new File(['b'], 'b.txt')] } });
    const draft = await screen.findByRole('list', { name: '待发送的附件' });
    await waitFor(() => expect(within(draft).queryByText('上传中')).not.toBeInTheDocument());
    await userEvent.click(within(draft).getByRole('button', { name: '移除 b.txt' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'DELETE' && c.url === `${STAGE}/att_2`)).toBe(true),
    );
  });

  it('撤掉回答上方的检索条件：用同一个问题重新回答，带上这一轮要去掉的条件', async () => {
    renderWithApp(<ChatPage />, { route: '/chat/c3', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    push(ev.runStarted(1));
    push(ev.asked(2, '财务部的报销标准', 1));
    push(ev.toolStarted(3, 'k1', 'knowledge_search', '{"query":"报销标准"}'));
    push(
      wire({
        id: '4',
        type: 'item.completed',
        run: 1,
        item: 'k1',
        kind: 'tool',
        data: { text: '{}', search: { documents: ['b:d1'], conditions: ['部门 = 财务部'], removed: [] } },
      }),
    );
    push(ev.message(5, '差旅按标准报销'));
    push(ev.runCompleted(6));
    await userEvent.click(await screen.findByRole('button', { name: '撤掉「部门 = 财务部」重新回答' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.url.endsWith('/messages')).at(-1)?.body).toBe(
        sentBody({
          text: '财务部的报销标准',
          mode: 'followup',
          language: 'zh',
          answer_mode: 'agent',
          dropped_conditions: ['部门 = 财务部'],
        }),
      ),
    );
  });

  it('提问 @ 过的东西显示在气泡上方；重新生成照原样带上，目录按路径重新展开', async () => {
    renderWithApp(<ChatPage />, { route: '/chat/c4', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    push(ev.runStarted(1));
    push(
      wire({
        id: '2',
        type: 'item.completed',
        run: 1,
        item: 'u2',
        kind: 'message',
        data: {
          role: 'user',
          text: '报销标准',
          mentions: [
            { type: 'folder', id: '财务', name: '财务' },
            { type: 'document', id: 'kb1/d1', name: '差旅办法', base: 'builtin.kb1', base_name: '报销制度' },
            { type: 'extension', id: 'p1', name: '销售库', kind: 'data_source', label: '数据源' },
          ],
        },
      }),
    );
    push(ev.message(3, '按标准报销'));
    push(ev.runCompleted(4));
    const shown = screen.getByRole('list', { name: '这条消息 @ 点名的内容' });
    expect(within(shown).getByText('差旅办法')).toBeInTheDocument();
    expect(within(shown).getByText('目录')).toBeInTheDocument();
    expect(within(shown).getByText('数据源')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: '重新生成' }));
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(1));
    const body = JSON.parse(String(calls.find((c) => c.url.endsWith('/messages'))?.body));
    expect(body.mentions).toEqual([
      { type: 'folder', id: '财务', name: '财务', bases: ['builtin.kb1', 'builtin.kb2'] },
      { type: 'document', id: 'kb1/d1', name: '差旅办法', base: 'builtin.kb1', base_name: '报销制度' },
      { type: 'extension', id: 'p1', name: '销售库', kind: 'data_source' },
    ]);
  });

  it('事件流里的提问带着附件时，消息上方显示文件', () => {
    renderWithApp(<ChatPage />, { route: '/chat/c2', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    push(ev.runStarted(1));
    push(ev.asked(2, '帮我核对', 1, 'u2', [{ name: '报表.xlsx', size: 2048 }]));
    expect(
      within(screen.getByRole('list', { name: '这条消息带的附件' })).getByText('报表.xlsx'),
    ).toBeInTheDocument();
  });

  it('会话页：渲染事件流、审批、停止与插话', async () => {
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    // 一般很快就连上，一进来不先写「正在连接…」
    expect(screen.queryByText('正在连接…')).not.toBeInTheDocument();
    act(() => streams[0]?.onStatus?.('connected'));
    push(ev.runStarted(1));
    push(ev.toolStarted(3, 'c9', 'write_file', '{"path":"报告.docx"}'));
    push(ev.approvalRequested('4.0', 'ap1', 'write_file', 'c9'));
    push(ev.runWaiting(4, 'ap1'));

    expect(screen.getByText('等待批准：write_file')).toBeInTheDocument();
    // 审批卡片照官方接管输入框的位置：输入框藏起来（不卸载），卡片上「允许一次」
    expect(screen.getByText('需要写入文件')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '允许' }));
    await waitFor(() =>
      expect(
        calls.find((c) => c.url === '/api/workspaces/default/conversations/c1/approvals/ap1')?.body,
      ).toBe('{"allow":true}'),
    );

    push(ev.approvalResolved(5, 'ap1', 'allowed-once'));
    await userEvent.type(screen.getByRole('textbox'), '顺便加上目录');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', metaKey: true });
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/messages'))?.body).toBe(
        sentBody({ text: '顺便加上目录', mode: 'steer', language: 'zh', answer_mode: 'agent' }),
      ),
    );
    expect(screen.getByText('顺便加上目录')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/workspaces/default/conversations/c1/cancel')).toBe(true),
    );

    push(ev.toolCompleted(6, 'c9', '已写入'));
    push(ev.message(7, '报告已生成[ID:1]'));
    push(ev.runCompleted(8));
    expect(await screen.findByText(/报告已生成/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /已完成 1 个步骤/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '重新生成' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.url.endsWith('/messages')).at(-1)?.body).toBe(
        sentBody({ text: '顺便加上目录', mode: 'followup', language: 'zh', answer_mode: 'agent' }),
      ),
    );
  });

  it('交付的文件：按官方 present 的路径挂在交付的那一轮下面，点开按路径读业务服务', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push({ url });
        return url.includes('/files/content') ? new Response('# 总结') : jsonResponse({}, 202);
      }),
    );
    renderWithApp(<ChatPage />, { route: '/chat/c5', path: '/chat/:conversationId' });
    push(ev.runStarted(1, 1));
    push(ev.message(2, '表格做好了', 1));
    push(ev.delivered(3, [{ path: '/sessions/c5/上一轮.md' }], 1));
    push(ev.runCompleted(4, 1));
    push(ev.runStarted(5, 2));
    push(ev.delivered(6, [{ path: '/sessions/c5/out/总结.md', description: '年度总结（按部门）' }], 2));
    push(ev.message(7, '总结已生成，可在下方查看。', 2));
    push(ev.runCompleted(8, 2));
    expect(await screen.findByText('总结.md')).toBeInTheDocument();
    const turns = screen.getAllByRole('article', { name: '智能体回答' });
    expect(turns).toHaveLength(2);
    expect(turns[0]).toHaveTextContent('上一轮.md');
    expect(turns[0]).not.toHaveTextContent('总结.md');
    // 说明末尾括号里的补充去掉（同官方交付卡片）
    expect(turns[1]).toHaveTextContent('年度总结');
    expect(turns[1]).not.toHaveTextContent('按部门');
    // 确认了这段对话在哪执行（取对话信息回来）后卡片才点得开
    await userEvent.click(await within(turns[1]!).findByRole('button', { name: '预览 总结.md' }));
    const sheet = await screen.findByRole('region', { name: /总结\.md/ });
    expect(await within(sheet).findByRole('heading', { name: '总结' })).toBeInTheDocument();
    expect(calls.map((c) => c.url)).toContain(
      // 宿主写法在入口处换成工作文件夹里的写法，交给来源的是相对路径（服务端三种写法都认）
      `/api/workspaces/default/conversations/c5/files/content?path=${encodeURIComponent('out/总结.md')}`,
    );
    expect(calls.some((c) => c.url.endsWith('/artifacts'))).toBe(false);
  });

  it('提问：卡片照官方接管输入框，作答后提交到提问接口；回答回来后是官方答卷气泡，输入框回来；待办条在输入框上方，接管时一起藏起来', async () => {
    renderWithApp(<ChatPage />, { route: '/chat/c6', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    push(ev.runStarted(1));
    push(
      ev.todos(2, [
        { content: '读取合同', status: 'completed' },
        { content: '导出台账', status: 'in_progress' },
      ]),
    );
    push(ev.toolStarted(3, 'call_1', 'ask_user_question', '{"questions":[]}'));
    push(ev.questionRequested(4, 'call_1'));
    push(ev.runWaitingInput('4.1', 'call_1'));

    // 这一轮停在提问那里：对话里一行「等待你回答」，卡片在输入框的位置（输入框藏起来）
    expect(screen.getByText('等待你回答')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '消息' })).toBeNull();
    // 待办条照官方是输入框那一块的一部分：卡片接管时一起藏起来
    expect(screen.queryByRole('button', { name: /任务/ })).toBeNull();
    // 推荐项照官方预选
    expect(screen.getByRole('radio', { name: 'Excel' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    await userEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(
        calls.find((c) => c.url === '/api/workspaces/default/conversations/c6/questions/call_1')?.body,
      ).toBe('{"answers":[{"id":"fmt","selected":["PDF"]}]}'),
    );
    push(ev.questionAnswered(5, 'call_1', [{ id: 'fmt', selected: ['PDF'] }]));
    const reply = await screen.findByRole('group', { name: '问题与回答' });
    expect(reply).toHaveTextContent('格式');
    expect(reply).toHaveTextContent('PDF');
    expect(screen.queryByRole('button', { name: '提交' })).toBeNull();
    expect(screen.getByRole('textbox', { name: '消息' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /执行：ask_user_question/ })).toBeNull();
    // 输入框回来，上方的待办条也回来：一行「任务 · 1 已完成 · 1 进行中」
    expect(screen.getByRole('button', { name: /任务.*1 已完成.*1 进行中/ })).toBeInTheDocument();
  });

  it('提问已结束（后端 question_not_found）：提示原因，卡片标成失效', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { detail: { code: 'question_not_found', message: '这个问题已经结束，不能再回答' } },
          404,
        ),
      ),
    );
    renderWithApp(<ChatPage />, { route: '/chat/c7', path: '/chat/:conversationId' });
    push(ev.runStarted(1));
    push(ev.questionRequested(2, 'call_1'));
    await userEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    await userEvent.click(screen.getByRole('button', { name: '提交' }));
    expect(await screen.findByText('这个问题已经结束，不能再回答')).toBeInTheDocument();
    expect(await screen.findByText('这个问题已经结束，请在输入框里直接回复')).toBeInTheDocument();
    // 卡片撤下，输入框回来
    expect(screen.queryByRole('button', { name: '提交' })).toBeNull();
    expect(screen.getByRole('textbox', { name: '消息' })).toBeInTheDocument();
  });

  it('会话不存在时禁用输入并说明原因', () => {
    renderWithApp(<ChatPage />, { route: '/chat/c2', path: '/chat/:conversationId' });
    act(() => streams[0]?.onFatal?.('要找的内容不存在或已删除'));
    expect(screen.getByText('要找的内容不存在或已删除')).toBeInTheDocument();
  });

  it('断线时提示正在重连；审批提交失败给出提示；发送失败撤回消息', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ detail: '审批不存在或已结束' }, 404)),
    );
    renderWithApp(<ChatPage />, { route: '/chat/c3', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('reconnecting', '无法连接服务'));
    expect(screen.getByText('连接中断，正在重连…')).toBeInTheDocument();
    push(ev.approvalRequested(1, 'ap9', 'bash', undefined, null));
    await userEvent.click(screen.getByRole('button', { name: '拒绝' }));
    expect(await screen.findByText('审批不存在或已结束')).toBeInTheDocument();
    // 提交失败：官方卡片回到可点，仍占着输入框的位置；审批在宿主那边结束后输入框回来
    expect(await screen.findByRole('button', { name: '拒绝' })).toBeEnabled();
    push(ev.approvalResolved(2, 'ap9', 'cancelled', null));
    await userEvent.type(await screen.findByRole('textbox'), '一句话');
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getAllByText('审批不存在或已结束').length).toBeGreaterThan(0));
    expect(screen.queryByLabelText('正在发送')).not.toBeInTheDocument();
  });
});

describe('新对话页输入框下面的扩展内容（chat.welcome）', () => {
  it('拿得到当前回答方式；点了就照那句、带着它给的 @ 开新对话', async () => {
    const { register } = await import('../../slots/registry');
    const source = {
      type: 'extension',
      kind: 'data_source',
      label: '数据源',
      id: 'p1',
      name: '销售库',
    } as const;
    register('chat.welcome', {
      Component: ({ answerMode, ask }) => (
        <button type="button" onClick={() => ask('上个月各区域的净收入', [source])}>
          示例 {answerMode}
        </button>
      ),
    });
    useAnswerMode.setState({ mode: 'agent' });
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    await userEvent.click(screen.getByRole('button', { name: '示例 agent' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/workspaces/default/conversations/c-new/messages')).toBe(true),
    );
    const sent = calls.find((c) => c.url === '/api/workspaces/default/conversations/c-new/messages');
    const body = JSON.parse(String(sent?.body));
    expect(body.text).toBe('上个月各区域的净收入');
    expect(body.mentions).toEqual([
      expect.objectContaining({ type: 'extension', kind: 'data_source', id: 'p1' }),
    ]);
  });
});

describe('挂了范围的对话（扩展给它定了名字与固定的回答方式）', () => {
  function withScope(scope: unknown) {
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) =>
        url === '/api/workspaces/default/conversations/c1/scope' ? jsonResponse(scope) : original(url, init),
      ),
    );
  }

  it('顶部写范围的名字；不显示回答方式，发消息按固定的那种', async () => {
    withScope({ label: '经营分析', answerMode: 'quick' });
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    expect(await screen.findByText('经营分析')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '回答方式' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('问经营分析…')).toBeInTheDocument();
    // @ 候选按这段对话的范围取（服务端收窄，例如专家对话只列专家能查的库）
    await waitFor(() =>
      expect(
        calls.some((c) => c.url.includes('mention-options') && c.url.includes('conversation_id=c1')),
      ).toBe(true),
    );
    await userEvent.type(screen.getByRole('textbox'), '上月华东区营收');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', metaKey: true });
    await waitFor(() =>
      expect(JSON.parse(String(calls.find((c) => c.url.endsWith('/c1/messages'))?.body)).answer_mode).toBe(
        'quick',
      ),
    );
  });

  it('扩展登记了 chat.top 就在任何对话顶上画它（拿得到对话 id 与这一轮在不在跑），不管有没有范围', async () => {
    const { register } = await import('../../slots/registry');
    const { useFileOpener } = await import('./components/fileLinkContext');
    register('chat.top', {
      Component: ({ conversationId, running }) => (
        <div>
          顶上：{conversationId} {running ? '在跑' : '空闲'}
          {/* 在文件链接的范围里：拿得到这段对话的文件打开器 */}
          {useFileOpener() ? ' 能开文件' : ''}
        </div>
      ),
    });
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    expect(await screen.findByText('顶上：c1 空闲 能开文件')).toBeInTheDocument();
  });

  it('扩展登记了 chat.pane，扩展组件里经文件打开器打开它：内容和标签上的字照扩展给的', async () => {
    const { register } = await import('../../slots/registry');
    const { useFileOpener } = await import('./components/fileLinkContext');
    register('chat.pane', {
      key: 'test-run',
      Icon: () => <svg aria-hidden="true" />,
      Component: ({ conversationId, id }) => (
        <div>
          进度面板：{conversationId} {id}
        </div>
      ),
    });
    function OpenRun() {
      const opener = useFileOpener();
      // 对话信息到了才有打开器：没有时不画按钮（扩展的组件也该这样）
      if (!opener?.openPane) return null;
      const { openPane } = opener;
      return (
        <button
          type="button"
          onClick={() => openPane({ pane: 'test-run', id: 'r1', title: '合同初审 · 进度' })}
        >
          看进度
        </button>
      );
    }
    register('chat.top', { Component: OpenRun });
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    await userEvent.click(await screen.findByRole('button', { name: '看进度' }));
    expect(await screen.findByText('进度面板：c1 r1')).toBeInTheDocument();
    expect(screen.getAllByText('合同初审 · 进度').length).toBeGreaterThan(0);
  });

  it('扩展登记了 chat.scope 就画它的顶部、开场和输入框下那行字：开场里点快捷提问就发出去', async () => {
    const { register } = await import('../../slots/registry');
    register('chat.scope', {
      Bar: ({ label }) => <div>专家：{label}</div>,
      Intro: ({ ask }) => (
        <button type="button" onClick={() => ask('上月营收是多少')}>
          快捷提问
        </button>
      ),
      Footnote: ({ conversationId, fallback }) => (
        <span>{conversationId === 'c1' ? '可查：销售库' : fallback}</span>
      ),
    });
    withScope({ label: '经营分析', answerMode: null });
    renderWithApp(<ChatPage />, { route: '/chat/c1', path: '/chat/:conversationId' });
    act(() => streams[0]?.onStatus?.('connected'));
    expect(await screen.findByText('专家：经营分析')).toBeInTheDocument();
    expect(screen.queryByText('经营分析', { exact: true })).not.toBeInTheDocument();
    expect(screen.getByText('可查：销售库')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: '回答方式' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: '快捷提问' }));
    await waitFor(() =>
      expect(JSON.parse(String(calls.find((c) => c.url.endsWith('/c1/messages'))?.body)).text).toBe(
        '上月营收是多少',
      ),
    );
  });
});

// 同一个对象只登记一次（登记表按对象认），几个用例登记的是同一项
const TEST_PRESET = {
  key: 'kw-test-mode',
  label: '测试模式',
  description: '智能体当面一步步做',
  placeholder: '说说你想做什么',
};

describe('会话预设（例如造插件的创造模式）', () => {
  async function registerPreset() {
    const { register } = await import('../../slots/registry');
    register('chat.presets', TEST_PRESET);
  }

  it('入口带着预设进新对话：回答方式下拉选好了它、占位换成它的；建对话带上；进了会话页下拉固定显示它', async () => {
    await registerPreset();
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      state: { text: '帮我做一个插件：', preset: 'kw-test-mode' },
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    expect(screen.getByRole('heading', { name: '有什么可以帮你？' })).toBeInTheDocument();
    // 预设能不能用是问过扩展才知道的（异步），问到了才选上
    await waitFor(() =>
      expect(screen.getByRole('group', { name: '回答方式' })).toHaveTextContent('测试模式'),
    );
    expect(screen.getByPlaceholderText('说说你想做什么')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), '记客户回访');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(streams).toHaveLength(1));
    const created = calls.find(
      (c) => c.method === 'POST' && c.url === '/api/workspaces/default/conversations',
    );
    expect(JSON.parse(String(created?.body)).preset).toBe('kw-test-mode');
    const group = await screen.findByRole('group', { name: '回答方式' });
    await waitFor(() => expect(group).toHaveTextContent('测试模式'));
    expect(group.querySelector('[aria-disabled="true"]')).not.toBeNull();
  });

  it('新对话页在回答方式下拉里选预设：建对话带上', async () => {
    await registerPreset();
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    await pickOption(document.body, '回答方式', /测试模式/);
    await userEvent.type(screen.getByRole('textbox'), '做个报销登记');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(streams).toHaveLength(1));
    const created = calls.find(
      (c) => c.method === 'POST' && c.url === '/api/workspaces/default/conversations',
    );
    expect(JSON.parse(String(created?.body)).preset).toBe('kw-test-mode');
  });

  it('扩展说这个人现在用不了的预设不列（例如不能装个人插件时的创造模式）', async () => {
    const { register } = await import('../../slots/registry');
    register('chat.presets', { key: 'kw-off-mode', label: '用不了的模式', available: async () => false });
    await registerPreset();
    renderWithApp(<ChatPage />, { route: '/chat', path: '/chat' });
    await userEvent.click(within(screen.getByRole('group', { name: '回答方式' })).getByRole('button'));
    expect(await screen.findByRole('option', { name: /测试模式/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /用不了的模式/ })).not.toBeInTheDocument();
  });

  it('服务端给普通智能体启用程序化工具调用，进入对话后锁定智能体模式', async () => {
    createdPreset = 'kw-ptc';
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    await userEvent.type(screen.getByRole('textbox'), '核对文件');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(streams).toHaveLength(1));
    const group = screen.getByRole('group', { name: '回答方式' });
    expect(group).toHaveTextContent('智能体');
    expect(group.querySelector('[aria-disabled="true"]')).not.toBeNull();
  });

  it('没选预设的新对话照旧，建对话不带 preset', async () => {
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <ChatPage /> },
    });
    await userEvent.type(screen.getByRole('textbox'), '你好');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(streams).toHaveLength(1));
    const created = calls.find(
      (c) => c.method === 'POST' && c.url === '/api/workspaces/default/conversations',
    );
    expect(JSON.parse(String(created?.body)).preset).toBeUndefined();
  });
});
