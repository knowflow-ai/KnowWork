import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import { register } from '../../../slots/registry';
import OverviewPage from './OverviewPage';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/workspaces/default';
const totals = (turns: number, failed: number, disliked: number) => ({
  turns,
  askers: 3,
  completed: turns - failed,
  failed,
  cancelled: 0,
  liked: 4,
  disliked,
  searched: 12,
  cost: '12.4',
  inputTokens: 52000,
  outputTokens: 8000,
});
const insights = (failed: number, disliked: number) => ({
  start: '2026-12-05',
  end: '2026-12-11',
  since: '2026-12-05T00:00:00+08:00',
  until: '2026-12-12T00:00:00+08:00',
  totals: totals(20, failed, disliked),
  previous: totals(10, 0, 0),
  days: [],
  endReasons: failed
    ? [
        { key: 'error', count: failed - 1, status: 'failed' },
        { key: 'blocked', count: 1, status: 'failed' },
      ]
    : [],
  dislikes: disliked ? [{ key: '', count: disliked, status: '' }] : [],
  uncited: 0,
  tools: [],
  bases: [],
});
const uploads = (submitted: boolean) => ({
  plugins: [],
  member_plugins: [{ id: 'pi_1', name: 'team-expense', scope: 'personal', owner: 'u-a', submitted }],
  settings: { allow_personal: true, allow_personal_device: true, blocked: [] },
  cloud_available: true,
});
const pending = {
  id: 'sub_1',
  skillId: 'p1',
  name: 'weekly-report',
  version: '1.0.0',
  manifest: { name: 'weekly-report', version: '1.0.0', files: [] },
  note: '',
  submittedBy: 'u1',
  status: 'pending',
  reviewNote: '',
  createdAt: '2026-12-10T08:00:00+00:00',
};

function api({ busy = true, system = false } = {}, extra: Parameters<typeof routeFetch>[0] = {}) {
  return routeFetch({
    [`GET ${B}/members`]: jsonResponse([
      { user_id: 'u1', role: 'owner', name: '李雷', email: 'li@corp.cn' },
      { user_id: 'u2', role: 'editor', name: '韩梅梅', email: 'han@corp.cn' },
    ]),
    [`GET ${B}/insights`]: jsonResponse(busy ? insights(3, 2) : insights(0, 0)),
    [`GET ${B}/skill-submissions`]: jsonResponse({ submissions: busy ? [pending] : [] }),
    [`GET ${B}/plugins/uploads`]: jsonResponse(uploads(busy)),
    'GET /api/system/check': jsonResponse({ allowed: system }),
    ...extra,
  });
}

/** 一条待办所在的那一行 */
const todo = (label: string) => screen.getByText(label).closest('li') as HTMLElement;

describe('后台总览', () => {
  it('需要处理：待审的技能、插件，最近 7 天失败和被点踩的轮次，各有直达的链接', async () => {
    api();
    renderWithApp(<OverviewPage />);
    expect(await screen.findByText('个技能等你审核')).toBeInTheDocument();
    expect(within(todo('个技能等你审核')).getByRole('link', { name: '去审核' })).toHaveAttribute(
      'href',
      '/admin/skills?tab=pending',
    );
    expect(await screen.findByText('个成员提交的插件等你处理')).toBeInTheDocument();
    expect(within(todo('个成员提交的插件等你处理')).getByRole('link')).toHaveAttribute(
      'href',
      '/admin/plugins?tab=members',
    );
    const failed = todo('轮运行失败');
    expect(within(failed).getByText('3')).toBeInTheDocument();
    expect(within(failed).getByText('占全部提问的 15%，出错 2 · 被拦截 1')).toBeInTheDocument();
    expect(within(failed).getByRole('link', { name: '看运行记录' }).getAttribute('href')).toContain(
      'status=failed',
    );
    expect(within(todo('轮回答被点踩')).getByRole('link').getAttribute('href')).toContain('signal=disliked');
    // 最近 7 天的数和问答大盘同一套
    expect(screen.getByText('20 轮')).toBeInTheDocument();
    expect(await screen.findByText(/2 名成员/)).toBeInTheDocument();
  });

  it('没有要处理的事时直说；运行状况只给系统管理员看', async () => {
    api({ busy: false });
    renderWithApp(<OverviewPage />);
    expect(await screen.findByText('眼下没有要处理的事')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '运行状况' })).not.toBeInTheDocument();
  });

  it('系统管理员看运行状况：没有默认模型、没有 worker、没配文档解析都标出来，并指到去处理的页面', async () => {
    api(
      { busy: false, system: true },
      {
        'GET /api/system/models': jsonResponse([
          { id: 'm1', provider_id: 'p1', alias: 'qwen', name: 'Qwen', capabilities: ['chat'], enabled: true },
          { id: 'm2', provider_id: 'p1', alias: 'old', name: 'Old', capabilities: ['chat'], enabled: false },
        ]),
        [`GET ${B}/jobs/overview`]: jsonResponse({ pools: [], workers: [], gates: [], kinds: [] }),
        'GET /api/system/document-parser': jsonResponse({ source: 'none', enabled: false }),
      },
    );
    renderWithApp(<OverviewPage />);
    expect(await screen.findByRole('heading', { name: '运行状况' })).toBeInTheDocument();
    const model = (await screen.findByText('没有默认模型')).closest('li') as HTMLElement;
    expect(within(model).getByText(/1 个在用、1 个停用/)).toBeInTheDocument();
    expect(within(model).getByRole('link')).toHaveAttribute('href', '/admin/models');
    expect(await screen.findByText('没有 worker 在线')).toBeInTheDocument();
    const parser = (await screen.findByText('没配置')).closest('li') as HTMLElement;
    expect(within(parser).getByRole('link')).toHaveAttribute('href', '/admin/models?tab=parser');
  });

  it('扩展登记的待办（例如知识缺口）和内置的排在一起', async () => {
    register('admin.overview.todo', {
      useTodos: () => [
        {
          key: 'gaps',
          count: 11,
          label: '条知识缺口待处理',
          sub: '8 条在各库里，3 条未归属',
          to: '/library',
          go: '去处理',
        },
        { key: 'zero', count: 0, label: '条不该出现', to: '/x', go: '去' },
      ],
    });
    api({ busy: false });
    renderWithApp(<OverviewPage />);
    expect(await screen.findByText('条知识缺口待处理')).toBeInTheDocument();
    expect(within(todo('条知识缺口待处理')).getByRole('link', { name: '去处理' })).toHaveAttribute(
      'href',
      '/library',
    );
    expect(screen.queryByText('条不该出现')).not.toBeInTheDocument();
    expect(screen.queryByText('眼下没有要处理的事')).not.toBeInTheDocument();
  });
});
