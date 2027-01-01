import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  browserTimeZone,
  cancelRun,
  createConversation,
  decideApproval,
  deleteConversation,
  eventsUrl,
  listConversations,
  MAX_MESSAGE_LENGTH,
  renameConversation,
  sendMessage,
  turnRequest,
  validateMessage,
  validateTitle,
} from './conversations';
import { jsonResponse, routeFetch } from '../test/render';

afterEach(() => vi.unstubAllGlobals());

describe('conversations api', () => {
  it('校验消息与名称', () => {
    expect(validateMessage('  ')).toBe('请输入内容');
    expect(validateMessage('x'.repeat(MAX_MESSAGE_LENGTH + 1))).toBe('内容太长，请精简到 20 万字以内');
    expect(validateMessage('你好')).toBeNull();
    expect(validateTitle(' ')).toBe('请输入名称');
    expect(validateTitle('x'.repeat(201))).toBe('名称不能超过 200 个字');
    expect(validateTitle('周报')).toBeNull();
  });

  it('不同操作生成独立请求号，同一次请求重试时可沿用原号', async () => {
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementation(async () => jsonResponse({ messageId: 'm' }));
    vi.stubGlobal('fetch', fetcher);
    const turn = turnRequest('继续', 'followup');
    await sendMessage('c', turn);
    await sendMessage('c', turn);
    await sendMessage('c', turn, 'retry-1');
    await sendMessage('c', turn, 'retry-1');
    await cancelRun('c');
    await decideApproval('c', 'a', true);
    const keys = fetcher.mock.calls.map(([, init]) => new Headers(init.headers).get('Idempotency-Key'));
    expect(keys.every(Boolean)).toBe(true);
    expect(keys.slice(2, 4)).toEqual(['retry-1', 'retry-1']);
    expect(new Set(keys).size).toBe(5);
  });

  it('按接口约定调用', async () => {
    const api = routeFetch({
      'POST /api/workspaces/default/conversations': jsonResponse({ id: 'c1', title: 't' }, 201),
      'POST /api/workspaces/default/conversations/*/messages': jsonResponse({ messageId: 'm' }, 202),
      'POST /api/workspaces/default/conversations/*/cancel': jsonResponse({ settled: true }),
      'POST /api/workspaces/default/conversations/*/approvals/*': jsonResponse({}),
      'PATCH /api/workspaces/default/conversations/*': jsonResponse({}),
      'DELETE /api/workspaces/default/conversations/*': new Response(null, { status: 204 }),
    });
    await expect(createConversation('标'.repeat(300))).resolves.toEqual({ id: 'c1', title: 't' });
    await sendMessage('a/b', turnRequest('hi', 'steer'));
    await sendMessage(
      'c1',
      turnRequest('再答', 'followup', {
        answerMode: 'quick',
        droppedConditions: ['部门 = 财务部'],
        mentions: [
          { type: 'document', id: 'kb1/d1', name: '差旅办法.pdf', base: 'builtin.kb1', baseName: '制度库' },
        ],
      }),
    );
    await cancelRun('c1');
    await decideApproval('c1', 'ap 1', true);
    await renameConversation('c1', '  新名  ');
    await deleteConversation('c1');
    const [create, send, resend, cancel, decide, rename, remove] = api.calls;
    expect((create?.body as { title: string }).title).toHaveLength(200);
    expect(send).toMatchObject({
      path: '/api/workspaces/default/conversations/a%2Fb/messages',
      body: { text: 'hi', mode: 'steer' },
    });
    expect(send?.body).not.toHaveProperty('dropped_conditions');
    expect(send?.body).not.toHaveProperty('answer_mode');
    const zone = browserTimeZone();
    expect(resend?.body).toEqual({
      text: '再答',
      mode: 'followup',
      ...(zone ? { time_zone: zone } : {}),
      answer_mode: 'quick',
      dropped_conditions: ['部门 = 财务部'],
      mentions: [
        { type: 'document', id: 'kb1/d1', name: '差旅办法.pdf', base: 'builtin.kb1', base_name: '制度库' },
      ],
    });
    expect(cancel?.path).toBe('/api/workspaces/default/conversations/c1/cancel');
    expect(decide).toMatchObject({
      path: '/api/workspaces/default/conversations/c1/approvals/ap%201',
      body: { allow: true },
    });
    expect(rename).toMatchObject({ method: 'PATCH', body: { title: '新名' } });
    expect(remove?.method).toBe('DELETE');
    expect(eventsUrl('c 1')).toBe('/api/workspaces/default/conversations/c%201/events');
  });

  it('发消息带上浏览器时区（模型按它算「今天」）；取不到时不带', async () => {
    const api = routeFetch({
      'POST /api/workspaces/default/conversations/*/messages': jsonResponse({ messageId: 'm' }, 202),
    });
    const real = Intl.DateTimeFormat;
    const zoned = vi
      .spyOn(Intl, 'DateTimeFormat')
      .mockImplementation(
        () => ({ resolvedOptions: () => ({ timeZone: 'Asia/Shanghai' }) }) as Intl.DateTimeFormat,
      );
    await sendMessage('c1', turnRequest('合同到期了吗', 'followup'));
    zoned.mockImplementation(() => {
      throw new RangeError('no time zone');
    });
    await sendMessage('c1', turnRequest('再看看', 'followup'));
    zoned.mockRestore();
    expect(Intl.DateTimeFormat).toBe(real);
    const [withZone, withoutZone] = api.calls;
    expect(withZone?.body).toMatchObject({ time_zone: 'Asia/Shanghai' });
    expect(withoutZone?.body).not.toHaveProperty('time_zone');
  });

  it('列表分页：带游标、解析下一页，坏数据丢弃', async () => {
    const api = routeFetch({
      'GET /api/workspaces/default/conversations': jsonResponse({
        items: [
          {
            id: 'c1',
            title: '周报',
            updatedAt: '2026-10-19T00:00:00+00:00',
            running: true,
            waiting: 'approval',
          },
          { title: '没有 id' },
          'x',
        ],
        next: '2026-10-18T00:00:00+00:00',
      }),
    });
    const page = await listConversations('2026-10-20T00:00:00+00:00');
    expect(page.items).toEqual([
      {
        id: 'c1',
        title: '周报',
        source: '',
        preset: '',
        createdAt: null,
        updatedAt: '2026-10-19T00:00:00+00:00',
        running: true,
        waiting: 'approval',
        unread: false,
        failed: false,
        pinnedAt: null,
        archivedAt: null,
      },
    ]);
    expect(page.next).toBe('2026-10-18T00:00:00+00:00');
    expect(api.calls[0]?.query.get('before')).toBe('2026-10-20T00:00:00+00:00');
    expect(api.calls[0]?.query.get('limit')).toBe('30');
  });

  it('新建会话带上第一条消息的回答方式与 @（服务端按回答方式定进不进「最近」）', async () => {
    const api = routeFetch({
      'POST /api/workspaces/default/conversations': jsonResponse({ id: 'c1', title: 't' }, 201),
    });
    const mention = {
      type: 'document',
      id: 'kb1/d1',
      name: '合同模板',
      base: 'builtin.kb1',
      baseName: '合同库',
    } as const;
    await createConversation('合同模板有哪些内容', { answerMode: 'agent', mentions: [mention] });
    await createConversation('你好', { answerMode: 'agent' });
    await createConversation('没选回答方式');
    expect(api.calls.map((c) => c.body)).toEqual([
      {
        title: '合同模板有哪些内容',
        first_turn: {
          answer_mode: 'agent',
          mentions: [
            { type: 'document', id: 'kb1/d1', name: '合同模板', base: 'builtin.kb1', base_name: '合同库' },
          ],
        },
      },
      { title: '你好', first_turn: { answer_mode: 'agent' } },
      { title: '没选回答方式' },
    ]);
  });

  it('创建会话返回不完整时报错', async () => {
    routeFetch({ 'POST /api/workspaces/default/conversations': jsonResponse({}, 201) });
    await expect(createConversation('x')).rejects.toThrow('服务返回的数据不完整');
    routeFetch({ 'GET /api/workspaces/default/conversations': jsonResponse('bad') });
    await expect(listConversations()).resolves.toEqual({ items: [], next: null });
  });
});
