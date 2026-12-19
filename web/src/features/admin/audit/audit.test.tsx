import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { pickOption } from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import AuditPage from './AuditPage';
import { actorTypeLabel, detailLines } from './labels';
import { auditCsv } from './exportCsv';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/workspaces/default';
const entry = (id: string, patch: Record<string, unknown> = {}) => ({
  id,
  occurredAt: '2026-10-19T01:00:00+00:00',
  actorType: 'human',
  actorId: 'u1',
  action: 'api_key.create',
  resourceType: 'api_key',
  resourceId: 'k1',
  result: 'success',
  statusCode: 201,
  ip: '10.0.0.8',
  detail: {},
  category: 'login',
  resourceName: null,
  sessionTitle: null,
  ...patch,
});

describe('AuditPage', () => {
  it('列出记录、显示操作者姓名与结果，可加载更多与筛选', async () => {
    const calls = routeFetch({
      [`GET ${B}/members`]: jsonResponse([
        { user_id: 'u1', role: 'owner', name: '李雷', email: 'li@corp.cn' },
      ]),
      [`GET ${B}/audit-logs`]: (call) =>
        jsonResponse(
          call.query.get('cursor')
            ? {
                items: [
                  entry('a2', { actorType: 'agent', actorId: null, result: 'denied', resourceType: null }),
                ],
                next: null,
              }
            : { items: [entry('a1'), { bad: true }], next: 'c1' },
        ),
    });
    renderWithApp(<AuditPage />);
    const row = (await screen.findByText('创建了 API Key k1')).closest('tr') as HTMLElement;
    expect(await within(row).findByText('李雷')).toBeInTheDocument();
    expect(within(row).getByText('成功')).toBeInTheDocument();
    expect(within(row).getByText('登录与凭据')).toBeInTheDocument();
    expect(calls.find('GET', `${B}/audit-logs`)[0]?.query.get('hideInternal')).toBe('true');
    await userEvent.click(screen.getByRole('button', { name: '加载更多' }));
    expect(await screen.findByText('被拒绝')).toBeInTheDocument();
    expect(screen.getByText('已加载 2 条')).toBeInTheDocument();

    // 按类别筛：「全部」不含内部调用，选了内部调用才列它们
    await userEvent.click(screen.getByRole('radio', { name: '权限变更' }));
    await waitFor(() =>
      expect(calls.find('GET', `${B}/audit-logs`).at(-1)?.query.get('category')).toBe('permission'),
    );
    await userEvent.click(screen.getByRole('radio', { name: '内部调用' }));
    await waitFor(() => {
      const last = calls.find('GET', `${B}/audit-logs`).at(-1)?.query;
      expect([last?.get('category'), last?.get('hideInternal')]).toEqual(['internal', null]);
    });
    await pickOption(document.body, '结果', '失败');
    await waitFor(() =>
      expect(calls.find('GET', `${B}/audit-logs`).at(-1)?.query.get('result')).toBe('failed'),
    );
  });

  it('无权查看时说明', async () => {
    routeFetch({
      [`GET ${B}/members`]: jsonResponse([]),
      [`GET ${B}/audit-logs`]: jsonResponse({ detail: '只有工作空间的所有者或管理员可以查看审计日志' }, 403),
    });
    renderWithApp(<AuditPage />);
    expect(await screen.findByText('没能加载审计日志，请刷新重试')).toBeInTheDocument();
  });

  it('操作者类型的叫法', () => {
    expect(actorTypeLabel('agent')).toBe('智能体');
    expect(actorTypeLabel('x')).toBe('x');
  });

  it('导出 CSV：带那句话和原始字段，逗号引号包起来，公式开头的格子垫单引号', () => {
    const csv = auditCsv(
      [
        entry('a1', {
          resourceName: '财务, "预算"',
          resourceType: 'department',
          action: 'department.update',
        }),
        entry('a2', { action: 'api_key.revoke', resourceId: '=HYPERLINK(1)' }),
      ] as never,
      () => '李雷',
    );
    const lines = csv.replace('\uFEFF', '').trim().split('\r\n');
    expect(lines[0]).toBe(
      '时间,操作者,操作者类型,做了什么,类别,结果,来源 IP,动作,对象类型,对象编号,对话编号',
    );
    expect(lines[1]).toContain(',"修改了部门「财务, ""预算""」",');
    expect(lines[1]).toContain(',department.update,department,k1,');
    expect(lines[2]).toContain(',吊销了 API Key =HYPERLINK(1),');
    expect(lines[2]).toContain(",'=HYPERLINK(1),");
    expect(csv.startsWith('\uFEFF')).toBe(true);
  });
});

describe('审计详情', () => {
  it('敏感词拦截：方向带工具名、命中词多了写总数、策略第几版，不记原文', () => {
    expect(
      detailLines('content_safety.blocked', {
        direction: 'tool_args',
        tool: 'send_email',
        words: ['星河计划', '某某银行'],
        word_count: 5,
        policy_version: 7,
      }),
    ).toEqual([
      { label: '方向', value: '工具参数：send_email' },
      { label: '命中词', value: '星河计划、某某银行 等 5 个' },
      { label: '策略版本', value: '第 7 版' },
    ]);
  });

  it('有详情的记录点「详情」打开抽屉，别的动作照原样列出', async () => {
    routeFetch({
      [`GET ${B}/members`]: jsonResponse([
        { user_id: 'u1', role: 'owner', name: '李雷', email: 'li@corp.cn' },
      ]),
      [`GET ${B}/audit-logs`]: jsonResponse({
        items: [
          entry('a1', {
            action: 'content_safety.blocked',
            result: 'denied',
            resourceType: 'conversation',
            resourceId: 'c1',
            detail: { direction: 'input', words: ['星河计划'], word_count: 1, policy_version: 2 },
          }),
          entry('a2'),
        ],
        next: null,
      }),
    });
    renderWithApp(<AuditPage />);
    expect(await screen.findByText('一段对话里的提问被敏感词拦下')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: '详情' });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[0]!);
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText('星河计划')).toBeInTheDocument();
    expect(within(sheet).getByText('第 2 版')).toBeInTheDocument();
    // 原始字段放在详情里：动作代码、对象编号、来源 IP
    expect(within(sheet).getByText('content_safety.blocked')).toBeInTheDocument();
    expect(within(sheet).getByText('conversation：c1')).toBeInTheDocument();
    expect(within(sheet).getByText('10.0.0.8')).toBeInTheDocument();
  });

  it('详情里常见的键写中文，别的照原名', () => {
    expect(detailLines('folders.create', { route: '/api/x', method: 'POST', other: 1 })).toEqual([
      { label: '接口', value: '/api/x' },
      { label: '请求方法', value: 'POST' },
      { label: 'other', value: '1' },
    ]);
  });

  it('每条写成一句话：对象写名字，智能体写替谁、在哪段对话里调用了什么', async () => {
    routeFetch({
      [`GET ${B}/members`]: jsonResponse([
        { user_id: 'u1', role: 'owner', name: '李雷', email: 'li@corp.cn' },
      ]),
      [`GET ${B}/audit-logs`]: jsonResponse({
        items: [
          entry('a1', {
            action: 'conversation.send',
            category: 'data',
            resourceType: 'conversation',
            resourceId: 'c9',
            resourceName: '查找绿毛怪相关资料',
          }),
          entry('a2', {
            actorType: 'agent',
            action: 'tool.execute',
            category: 'tool',
            resourceType: 'tool',
            resourceId: 'knowledge_search',
            sessionId: 'c9',
            sessionTitle: '查找绿毛怪相关资料',
          }),
          entry('a3', {
            action: 'folders.create',
            category: 'config',
            resourceType: 'folders',
            resourceId: null,
          }),
        ],
        next: null,
      }),
    });
    renderWithApp(<AuditPage />);
    expect(await screen.findByText('在对话「查找绿毛怪相关资料」里发了一条消息')).toBeInTheDocument();
    const agent = screen
      .getByText('在对话「查找绿毛怪相关资料」里调用了「检索知识库」')
      .closest('tr') as HTMLElement;
    expect(within(agent).getByText('智能体')).toBeInTheDocument();
    expect(await within(agent).findByText('替 李雷')).toBeInTheDocument();
    expect(screen.getByText('调用了接口 folders.create')).toBeInTheDocument();
  });
});

describe('扩展动作的句子', () => {
  it('服务端路由声明了动作名的，用扩展经插槽给的句子；没给的照旧写调用了哪个接口', async () => {
    const { register } = await import('../../../slots/registry');
    const { auditSentence } = await import('./sentence');
    register('audit.sentences', {
      sentences: { 'library.check_now': '点了「立即检查」', 'library.base_update': '修改了知识库{o}' },
    });
    const at = (patch: Record<string, unknown>) =>
      ({
        ...entry('x'),
        resourceName: null,
        sessionId: null,
        sessionTitle: null,
        category: 'config',
        ...patch,
      }) as never;
    expect(auditSentence(at({ action: 'library.check_now', resourceType: null, resourceId: null }))).toBe(
      '点了「立即检查」',
    );
    expect(
      auditSentence(
        at({ action: 'library.base_update', resourceType: 'knowledge_base', resourceName: '差旅与报销' }),
      ),
    ).toBe('修改了知识库「差旅与报销」');
    expect(auditSentence(at({ action: 'library.other' }))).toBe('调用了接口 library.other');
  });

  it('没登记动作名的接口写它在接口文档里的中文标题（服务端给 operation），对象接在后面', async () => {
    const { auditSentence } = await import('./sentence');
    const at = (patch: Record<string, unknown>) =>
      ({ ...entry('x'), sessionId: null, category: 'config', operation: null, ...patch }) as never;
    expect(
      auditSentence(
        at({ action: 'cancel.create', operation: '取消后台任务', resourceType: 'cancel', resourceId: 'j1' }),
      ),
    ).toBe('取消后台任务 j1');
    expect(
      auditSentence(
        at({
          action: 'attachment.upload',
          operation: '上传附件到会话',
          resourceType: 'conversation',
          resourceName: '差旅',
        }),
      ),
    ).toBe('往对话「差旅」里上传了附件');
  });
});
