import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent, { pickOption } from '../../../test/user';
import { jsonResponse, ME, renderWithApp, routeFetch, type RecordedCall } from '../../../test/render';
import type { Skill } from '../../../api/skills';
import { register } from '../../../slots/registry';
import SkillsPage from './SkillsPage';
import { canPublish, newVersionText, skillState } from './skillsModel';
import { reasonLabel, stageLabel, successRate } from './runsModel';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/workspaces/default';

const manifest = (name: string, version = '1.0.0') => ({
  name,
  description: `${name} 的说明`,
  version,
  allowedTools: ['bash', 'present'],
  completionTools: ['present'],
  env: [{ name: 'REPORT_API_KEY', required: true, description: '报表系统的密钥' }],
});

const raw = (over: Record<string, unknown>) => ({
  id: 'sk_1',
  scope: 'workspace',
  name: 'weekly-report',
  description: '汇总本周工作记录生成周报',
  status: 'published',
  enabled: true,
  draftRevision: 3,
  hasUnpublishedChanges: false,
  publishedVersion: '1.0.0',
  draft: manifest('weekly-report'),
  published: manifest('weekly-report'),
  updatedAt: '2026-10-19T08:00:00+00:00',
  defaultInstall: true,
  category: '',
  ...over,
});

const upper = (over: Record<string, unknown>) => ({
  key: 'platform:pk1',
  name: 'company-style',
  description: '公司公文格式',
  source: 'platform',
  version: '2.0.0',
  off: false,
  narrowed: false,
  resource: 'skill:pk1',
  defaultInstall: true,
  category: '',
  ...over,
});

const SKILLS = [
  raw({}),
  raw({
    id: 'sk_2',
    name: 'contract-review',
    description: '逐条核对合同条款',
    status: 'draft',
    publishedVersion: null,
  }),
  raw({ id: 'sk_3', name: 'tender-diff', description: '对比两版标书', enabled: false }),
];

function api(extra = {}) {
  return routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    [`GET ${B}/skills`]: jsonResponse({ skills: SKILLS }),
    [`GET ${B}/platform-skills`]: jsonResponse({ skills: [] }),
    [`GET ${B}/grants`]: jsonResponse([]),
    [`GET ${B}/skill-submissions`]: jsonResponse({ submissions: [] }),
    [`GET ${B}/members`]: jsonResponse([{ user_id: 'u1', role: 'owner', name: '李雷', email: 'li@corp.cn' }]),
    ...extra,
  });
}

const rowOf = async (name: string) => (await screen.findByText(name)).closest('tr') as HTMLElement;
const openMenu = async (name: string) =>
  userEvent.click(within(await rowOf(name)).getByRole('button', { name: `管理「${name}」` }));
async function manage(name: string, action: string) {
  await openMenu(name);
  await userEvent.click(await screen.findByRole('menuitem', { name: action }));
}
const openDetailOf = async (name: string) =>
  userEvent.click(within(await rowOf(name)).getByRole('button', { name }));

describe('技能管理页', () => {
  it('内置、企业、空间的在一个列表里；状态只说上没上架、是不是默认安装，动作只露一个', async () => {
    api({
      [`GET ${B}/skills`]: jsonResponse({
        skills: [
          ...SKILLS,
          raw({ id: 'sk_4', name: 'optional-one', defaultInstall: false, category: '办公' }),
        ],
      }),
      [`GET ${B}/platform-skills`]: jsonResponse({
        skills: [
          upper({}),
          upper({ key: 'bundled:office-docx', name: 'office-docx', source: 'bundled', version: '' }),
        ],
      }),
    });
    renderWithApp(<SkillsPage />);
    const weekly = await rowOf('weekly-report');
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('office-docx内置');
    expect(rows[1]).toHaveTextContent('company-style企业 · 2.0.0');
    expect(rows[2]).toHaveTextContent('weekly-report空间 · 1.0.0');
    expect(screen.getByRole('tab', { name: '技能列表' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('columnheader', { name: '分发方式' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: '使用范围' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: '网页端' })).toBeNull();
    expect(within(weekly).getByText('默认安装')).toBeInTheDocument();
    const optional = await rowOf('optional-one');
    expect(optional).toHaveTextContent('空间 · 办公 · 1.0.0');
    expect(within(optional).getByText('按需安装')).toBeInTheDocument();
    // 草稿、停用的都是未上架
    for (const name of ['contract-review', 'tender-diff']) {
      expect(within(await rowOf(name)).getByText('未上架')).toBeInTheDocument();
      expect(within(await rowOf(name)).getByRole('button', { name: /^管理/ })).toBeInTheDocument();
    }
    expect(within(weekly).getByRole('button', { name: /^管理/ })).toBeInTheDocument();
  });

  it('扩展的页签排在内置页签后面（例如扩展自己的技能相关设置）', async () => {
    const { register } = await import('../../../slots/registry');
    register('admin.skills.tabs', { key: 'learning-test', label: '扩展的页签', children: <p>扩展的设置</p> });
    api();
    renderWithApp(<SkillsPage />);
    await userEvent.click(await screen.findByRole('tab', { name: '扩展的页签' }));
    expect(await screen.findByText('扩展的设置')).toBeInTheDocument();
  });

  it('上传技能包：把 ZIP 原样发给服务端', async () => {
    const calls = api({ [`POST ${B}/skills`]: jsonResponse(raw({ id: 'sk_9', status: 'draft' }), 201) });
    renderWithApp(<SkillsPage />);
    await rowOf('weekly-report');
    const zip = new File([new Uint8Array([80, 75, 3, 4])], 'skill.zip', { type: 'application/zip' });
    fireEvent.change(screen.getAllByLabelText('选择技能包')[0]!, { target: { files: [zip] } });
    await waitFor(() => expect(calls.find('POST', `${B}/skills`)).toHaveLength(1));
    const posted = calls.fetchMock.mock.calls.map(([, i]) => i).find((i) => i?.method === 'POST');
    expect(posted?.body).toBe(zip);
    expect((posted?.headers as Record<string, string>)['Content-Type']).toBe('application/zip');
    expect(await screen.findByText('已上传，上架后成员才看得到')).toBeInTheDocument();
  });

  it('上架没发布过的：一个对话框里填版本号、选要不要默认安装，带上草稿修订号', async () => {
    const calls = api({
      [`POST ${B}/skills/sk_2/publish`]: jsonResponse(
        { id: 'rel_1', version: '2.0.0', releasedBy: 'u1' },
        201,
      ),
    });
    renderWithApp(<SkillsPage />);
    await manage('contract-review', '上架');
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText('版本号');
    expect(input).toHaveValue('1.0.0');
    await userEvent.clear(input);
    await userEvent.type(input, '2 0');
    await userEvent.click(within(dialog).getByRole('button', { name: '上架' }));
    expect(await within(dialog).findByText('版本号只能用字母、数字和 . + -')).toBeInTheDocument();
    await userEvent.clear(input);
    await userEvent.type(input, '2.0.0');
    await userEvent.click(within(dialog).getByRole('checkbox'));
    await userEvent.click(within(dialog).getByRole('button', { name: '上架' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/skills/sk_2/publish`)[0]?.body).toEqual({
        version: '2.0.0',
        default_install: true,
      }),
    );
    const posted = calls.fetchMock.mock.calls.find(([url]) => String(url).endsWith('/sk_2/publish'))?.[1];
    expect((posted?.headers as Record<string, string>)['If-Match']).toBe('3');
  });

  it('下架要确认；发布过的重新上架不用填版本号，不勾就只放进市场', async () => {
    const calls = api({
      [`POST ${B}/skills/sk_1/disable`]: jsonResponse(raw({ enabled: false })),
      [`POST ${B}/skills/sk_3/enable`]: jsonResponse(raw({ id: 'sk_3' })),
    });
    renderWithApp(<SkillsPage />);
    await manage('weekly-report', '下架');
    expect(await screen.findByText('下架「weekly-report」？已经装了的成员也用不了')).toBeInTheDocument();
    expect(calls.find('POST', `${B}/skills/sk_1/disable`)).toHaveLength(0);
    await userEvent.click(screen.getAllByRole('button', { name: '下架' }).at(-1)!);
    await waitFor(() => expect(calls.find('POST', `${B}/skills/sk_1/disable`)).toHaveLength(1));
    await manage('tender-diff', '上架');
    const dialog = await screen.findByRole('dialog', { name: /上架/ });
    expect(within(dialog).queryByLabelText('版本号')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: '上架' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/skills/sk_3/enable`)[0]?.body).toEqual({ default_install: false }),
    );
  });

  it('上架后更新，管理菜单保留发布新版本和下架；发布不动默认安装', async () => {
    const calls = api({
      [`GET ${B}/skills`]: jsonResponse({
        skills: [raw({ hasUnpublishedChanges: true, draft: manifest('weekly-report', '1.1.0') })],
      }),
      [`POST ${B}/skills/sk_1/publish`]: jsonResponse(
        { id: 'rel_2', version: '1.1.0', releasedBy: 'u1' },
        201,
      ),
    });
    renderWithApp(<SkillsPage />);
    const row = await rowOf('weekly-report');
    expect(within(row).getByText('有新版本 1.1.0')).toBeInTheDocument();
    expect(within(row).getByText('默认安装')).toBeInTheDocument();
    await openMenu('weekly-report');
    expect(await screen.findByRole('menuitem', { name: '下架' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await manage('weekly-report', '发布新版本');
    const dialog = await screen.findByRole('dialog', { name: /新版本/ });
    expect(within(dialog).getByText(/现在用的是 1\.0\.0/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '发布' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/skills/sk_1/publish`)[0]?.body).toEqual({ version: '1.1.0' }),
    );
  });

  it('「…」里取消默认安装、改分类', async () => {
    const calls = api({
      [`POST ${B}/skills/sk_1/enable`]: jsonResponse(raw({ defaultInstall: false })),
      [`PUT ${B}/skills/sk_1/category`]: jsonResponse(raw({ category: '办公' })),
    });
    renderWithApp(<SkillsPage />);
    await openMenu('weekly-report');
    await userEvent.click(await screen.findByRole('menuitem', { name: '取消默认安装' }));
    await userEvent.click(await screen.findByRole('button', { name: '取消默认安装' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/skills/sk_1/enable`)[0]?.body).toEqual({ default_install: false }),
    );
    await openMenu('weekly-report');
    await userEvent.click(await screen.findByRole('menuitem', { name: '改分类' }));
    const dialog = await screen.findByRole('dialog', { name: /的分类/ });
    await userEvent.type(within(dialog).getByLabelText('分类'), '办公');
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('PUT', `${B}/skills/sk_1/category`)[0]?.body).toEqual({ category: '办公' }),
    );
  });

  it('删除要二次确认', async () => {
    const calls = api({ [`DELETE ${B}/skills/sk_1`]: new Response(null, { status: 204 }) });
    renderWithApp(<SkillsPage />);
    await openMenu('weekly-report');
    await userEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    expect((await screen.findAllByText(/^删除「weekly-report」？/)).length).toBeGreaterThan(0);
    expect(calls.find('DELETE', `${B}/skills/sk_1`)).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(calls.find('DELETE', `${B}/skills/sk_1`)).toHaveLength(1));
  });

  it('详情：可调用的工具、完成判据、环境变量与发布记录（发布人显示名字）', async () => {
    api({
      [`GET ${B}/skills/sk_1`]: jsonResponse({
        ...raw({}),
        releases: [
          { id: 'rel_1', version: '1.0.0', releasedBy: 'u1', releasedAt: '2026-10-18T08:00:00+00:00' },
        ],
      }),
    });
    renderWithApp(<SkillsPage />);
    await openDetailOf('weekly-report');
    const drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByText('REPORT_API_KEY')).toBeInTheDocument();
    expect(within(drawer).getAllByText('present').length).toBeGreaterThan(0);
    expect(within(drawer).getByText('报表系统的密钥')).toBeInTheDocument();
    expect(await within(drawer).findByText('李雷')).toBeInTheDocument();
  });
});

const DETAIL = { ...raw({}), releases: [] };

const VERSIONS = [
  {
    version: '1.1.0',
    runs: 5,
    succeeded: 2,
    failed: 2,
    cancelled: 1,
    avgDurationMs: 2500,
    avgTokens: 1200,
    topFailureStage: 'knowledge',
    lastRunAt: '2026-10-21T08:00:00+00:00',
  },
];

const run = (over: Record<string, unknown>) => ({
  id: 'r1',
  version: '1.1.0',
  selectionMode: 'manual',
  status: 'succeeded',
  failureStage: null,
  failureCode: null,
  userId: 'u1',
  startedAt: '2026-10-21T08:00:00+00:00',
  durationMs: 3200,
  totalTokens: 900,
  cost: '0.01',
  artifactCount: 1,
  steps: 2,
  failedSteps: 0,
  conversationId: 'c_1',
  turn: 3,
  title: '周报',
  ...over,
});

describe('技能详情的最近运行', () => {
  const openDetail = async () => {
    renderWithApp(<SkillsPage />);
    await openDetailOf('weekly-report');
    return screen.findByRole('dialog');
  };

  it('不是空间管理员只有概览，不出现最近运行', async () => {
    api({
      [`GET ${B}/skills/sk_1`]: jsonResponse(DETAIL),
      [`GET ${B}/me/check`]: jsonResponse({ allowed: false }),
    });
    const drawer = await openDetail();
    expect(await within(drawer).findByText('REPORT_API_KEY')).toBeInTheDocument();
    expect(within(drawer).queryByRole('tab', { name: '最近运行' })).not.toBeInTheDocument();
  });

  it('管理员看按版本汇总与每次运行，可按状态筛选，点开看那一轮的每一步', async () => {
    const calls = api({
      [`GET ${B}/skills/sk_1`]: jsonResponse(DETAIL),
      [`GET ${B}/me/check`]: jsonResponse({ allowed: true }),
      [`GET ${B}/skills/sk_1/runs/summary`]: jsonResponse({ versions: VERSIONS }),
      [`GET ${B}/skills/sk_1/runs`]: (call: RecordedCall) =>
        jsonResponse({
          items:
            call.query.get('status') === 'failed'
              ? [
                  run({
                    id: 'r2',
                    status: 'failed',
                    failureStage: 'tool',
                    failureCode: 'completion_missing',
                    failedSteps: 1,
                  }),
                ]
              : [run({}), run({ id: 'r3', selectionMode: 'workflow', conversationId: null, turn: null })],
          next: null,
        }),
      [`GET ${B}/runs/c_1/turns/3`]: jsonResponse({ detail: '测试里不展开' }, 404),
    });
    const drawer = await openDetail();
    await userEvent.click(await within(drawer).findByRole('tab', { name: '最近运行' }));
    const versionRow = (await within(drawer).findByText('50%')).closest('tr') as HTMLElement;
    expect(within(versionRow).getByText('1.1.0')).toBeInTheDocument();
    expect(within(versionRow).getByText('知识库')).toBeInTheDocument();
    expect(await within(drawer).findByText('用户调用')).toBeInTheDocument();
    expect(within(drawer).getByText('固定工作流')).toBeInTheDocument();
    const since = calls.find('GET', `${B}/skills/sk_1/runs`)[0]!.query.get('since');
    expect(Date.now() - Date.parse(since!)).toBeGreaterThan(29 * 24 * 3600 * 1000);

    await pickOption(drawer, '状态', '失败');
    expect(await within(drawer).findByText('没完成技能要求的步骤')).toBeInTheDocument();
    expect(within(drawer).getByText('1 次出错')).toBeInTheDocument();
    expect(calls.find('GET', `${B}/skills/sk_1/runs`).at(-1)!.query.get('status')).toBe('failed');

    await userEvent.click(within(drawer).getByText('没完成技能要求的步骤'));
    await waitFor(() => expect(calls.find('GET', `${B}/runs/c_1/turns/3`)).toHaveLength(1));
  });
});

describe('技能显示规则', () => {
  const skills = SKILLS.map((s) => s as unknown as Skill);

  it('停用优先于发布状态；草稿或有未发布修改时可以发布', () => {
    expect(skills.map(skillState)).toEqual(['published', 'draft', 'disabled']);
    expect(canPublish(skills[0]!)).toBe(false);
    expect(canPublish({ ...skills[0]!, hasUnpublishedChanges: true })).toBe(true);
    expect(canPublish(skills[1]!)).toBe(true);
  });

  it('运行的失败阶段、原因与成功率：厂商错误码不露出，取消不算进成功率', () => {
    expect([stageLabel('tool'), stageLabel(null), stageLabel('new-stage')]).toEqual(['工具', '—', '其他']);
    expect(reasonLabel('generation', 'RATE_LIMIT')).toBe('模型调用失败');
    expect(reasonLabel('step', 'completion_missing')).toBe('没完成技能要求的步骤');
    expect(reasonLabel('tool', null)).toBe('');
    expect(successRate(VERSIONS[0] as never)).toBe('50%');
    expect(successRate({ ...VERSIONS[0], succeeded: 0, failed: 0 } as never)).toBe('—');
  });

  it('有新版本：上架着、又有没发布的修改才算，没写版本号的只说有', () => {
    const changed = { ...skills[0]!, defaultInstall: true, hasUnpublishedChanges: true };
    expect(newVersionText(skills[0]!)).toBeUndefined();
    expect(newVersionText({ ...changed, draft: { ...changed.draft!, version: '1.2.0' } })).toBe(
      '有新版本 1.2.0',
    );
    expect(newVersionText({ ...changed, draft: { ...changed.draft!, version: '' } })).toBe('有新版本');
    expect(newVersionText({ ...changed, enabled: false })).toBeUndefined();
  });
});

const files = (...pairs: [string, string][]) => pairs.map(([path, sha256]) => ({ path, sha256, size: 10 }));

const pendingSub = {
  id: 'sub_1',
  skillId: 'p1',
  name: 'my-notes',
  version: '1.1.0',
  manifest: { ...manifest('my-notes', '1.1.0'), files: files(['SKILL.md', 'b'], ['new.py', 'n']) },
  note: '部门都用得上',
  submittedBy: 'u1',
  status: 'pending',
  reviewNote: '',
  createdAt: '2026-10-29T08:00:00+00:00',
};

function reviewApi(target: unknown, extra = {}) {
  return api({
    [`GET ${B}/skill-submissions`]: jsonResponse({ submissions: [pendingSub] }),
    [`GET ${B}/skill-submissions/sub_1`]: jsonResponse({
      ...pendingSub,
      content: '第一步\n改过的第二步',
      target,
      nameTaken: false,
    }),
    [`GET ${B}/departments`]: jsonResponse([]),
    [`GET ${B}/groups`]: jsonResponse([]),
    ...extra,
  });
}

describe('技能审核', () => {
  it('扩展登记的类型：列表与标题写给人看的名字并标类型，抽屉里放扩展登记的预览（拿到这次和空间里那份的定义）', async () => {
    const seen: unknown[] = [];
    register('skills.kind.preview', {
      kind: 'flow-test',
      Component: ({ definition, before }) => {
        seen.push({ definition, before });
        return <p>预览：{String(definition.title)}</p>;
      },
    });
    const kinded = {
      ...pendingSub,
      name: 'auto-1a2b3c4d',
      kindLabel: '流程',
      title: '合同初审',
      manifest: { ...pendingSub.manifest, kind: 'flow-test', kindDefinition: { title: '合同初审' } },
    };
    api({
      [`GET ${B}/skill-submissions`]: jsonResponse({ submissions: [kinded] }),
      [`GET ${B}/skill-submissions/sub_1`]: jsonResponse({
        ...kinded,
        content: '任务一览',
        target: null,
        nameTaken: false,
      }),
      [`GET ${B}/departments`]: jsonResponse([]),
      [`GET ${B}/groups`]: jsonResponse([]),
    });
    renderWithApp(<SkillsPage />, { route: '/admin/skills?tab=pending' });
    const row = await rowOf('合同初审');
    expect(within(row).getByText(/流程/)).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: '合同初审' }));
    expect(await screen.findByText('审核「合同初审」')).toBeInTheDocument();
    expect(await screen.findByText('预览：合同初审')).toBeInTheDocument();
    expect(seen.at(-1)).toEqual({ definition: { title: '合同初审' }, before: null });
  });

  it('「发布审核」标签带数量，列出提交人与附言', async () => {
    reviewApi(null);
    renderWithApp(<SkillsPage />, { route: '/admin/skills?tab=pending' });
    expect(await screen.findByRole('tab', { name: '发布审核（1 个待审核）' })).toBeInTheDocument();
    const row = await rowOf('my-notes');
    expect(within(row).getByText('李雷')).toBeInTheDocument();
    expect(within(row).getByText('部门都用得上')).toBeInTheDocument();
  });

  it('更新已有技能：正文逐行对比、文件增删改，通过就是发布成新版本，不问给谁用', async () => {
    const calls = reviewApi(
      {
        skillId: 'sk_1',
        publishedVersion: '1.0.0',
        hasUnpublishedChanges: true,
        defaultInstall: true,
        manifest: { ...manifest('my-notes'), files: files(['SKILL.md', 'a'], ['old.md', 'o']) },
        content: '第一步\n第二步',
      },
      { [`POST ${B}/skill-submissions/sub_1/approve`]: jsonResponse(raw({ id: 'sk_1' })) },
    );
    renderWithApp(<SkillsPage />, { route: '/admin/skills?tab=pending' });
    await openDetailOf('my-notes');
    const text = await screen.findByLabelText('SKILL.md 正文');
    expect(within(text).getByText(/- 第二步/)).toBeInTheDocument();
    expect(within(text).getByText(/\+ 改过的第二步/)).toBeInTheDocument();
    expect(screen.getByText('空间里这份技能有还没发布的修改，通过会覆盖掉。')).toBeInTheDocument();
    expect(within((await screen.findByText('new.py')).closest('tr')!).getByText('新增')).toBeInTheDocument();
    expect(within(screen.getByText('old.md').closest('tr')!).getByText('删除')).toBeInTheDocument();

    const sheet = await screen.findByRole('dialog', { name: /审核/ });
    await userEvent.click(within(sheet).getByRole('button', { name: '通过并上架' }));
    const dialog = await screen.findByRole('dialog', { name: /通过并上架/ });
    expect(within(dialog).queryByText('给谁用')).not.toBeInTheDocument();
    // 原来是默认安装的：照样默认不勾，写明不勾会取消
    expect(within(dialog).getByRole('checkbox')).not.toBeChecked();
    expect(within(dialog).getByText(/它现在是默认安装。不勾就取消/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('checkbox'));
    expect(within(dialog).queryByText(/它现在是默认安装/)).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: '通过并上架' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/skill-submissions/sub_1/approve`)[0]?.body).toEqual({
        publish: true,
        default_install: true,
      }),
    );
    expect(calls.find('PUT', `${B}/grants/users`)).toHaveLength(0);
  });

  it('第一次进空间：在行上直接通过，按选的对象授权（默认全体成员）', async () => {
    const calls = reviewApi(null, {
      [`POST ${B}/skill-submissions/sub_1/approve`]: jsonResponse(raw({ id: 'sk_new', status: 'draft' })),
      [`PUT ${B}/grants/users`]: jsonResponse({ resource: 'skill:sk_new', subjects: ['role:editor'] }),
    });
    renderWithApp(<SkillsPage />, { route: '/admin/skills?tab=pending' });
    await userEvent.click(within(await rowOf('my-notes')).getByRole('button', { name: '通过并上架' }));
    const dialog = await screen.findByRole('dialog', { name: /通过并上架/ });
    expect(within(dialog).getByText('给谁用')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '通过并上架' }));
    await waitFor(() =>
      expect(calls.find('PUT', `${B}/grants/users`)[0]?.body).toEqual({
        resource: 'skill:sk_new',
        subjects: ['role:editor'],
      }),
    );
    expect(calls.find('POST', `${B}/skill-submissions/sub_1/approve`)[0]?.body).toEqual({
      publish: true,
      default_install: false,
    });
  });

  it('退回要写原因', async () => {
    const calls = reviewApi(null, {
      [`POST ${B}/skill-submissions/sub_1/reject`]: jsonResponse({ ...pendingSub, status: 'rejected' }),
    });
    renderWithApp(<SkillsPage />, { route: '/admin/skills?tab=pending' });
    await userEvent.click(within(await rowOf('my-notes')).getByRole('button', { name: '退回' }));
    const dialog = await screen.findByRole('dialog', { name: /退回/ });
    await userEvent.click(within(dialog).getByRole('button', { name: '退回' }));
    expect(await within(dialog).findByText('请写退回的原因')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('原因'), '和合同初审重复');
    await userEvent.click(within(dialog).getByRole('button', { name: '退回' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/skill-submissions/sub_1/reject`)[0]?.body).toEqual({
        reason: '和合同初审重复',
      }),
    );
  });
});

describe('扩展登记的类型（例如带结构化定义的那种技能）', () => {
  it('照常列在空间技能里：写它的名字、标类型；行上有扩展按类型给的操作，普通技能没有', async () => {
    register('admin.skills.item.actions', {
      useActions: () => ({
        actionsOf: (skill) => (skill.kind === 'flow-test' ? [{ key: 'open', label: '打开编辑页' }] : []),
      }),
    });
    const kinded = raw({
      id: 'sk_9',
      name: 'auto-1a2b3c4d',
      kindLabel: '流程',
      title: '合同初审',
      draft: { ...manifest('auto-1a2b3c4d'), kind: 'flow-test', kindDefinition: { title: '合同初审' } },
    });
    api({
      [`GET ${B}/skills`]: jsonResponse({ skills: [raw({}), kinded] }),
      [`GET ${B}/grants`]: jsonResponse([]),
    });
    renderWithApp(<SkillsPage />, { route: '/admin/skills' });
    const row = await rowOf('合同初审');
    expect(row).toHaveTextContent('空间 · 流程');
    expect(within(row).queryByText('auto-1a2b3c4d')).not.toBeInTheDocument();
    await openMenu('合同初审');
    expect(await screen.findByRole('menuitem', { name: '打开编辑页' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '上传新版本' })).toBeInTheDocument(); // 其余操作同普通技能
    await userEvent.keyboard('{Escape}');
    await openMenu('weekly-report');
    expect(await screen.findByRole('menuitem', { name: '上传新版本' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '打开编辑页' })).toBeNull();
  });
});

describe('企业技能、内置技能在本空间', () => {
  it('能下架、上架、改默认安装，不能上传新版本、删除；点名字看说明', async () => {
    const calls = api({
      [`GET ${B}/platform-skills`]: jsonResponse({
        skills: [
          upper({ name: 'auto-1a2b3c4d', kindLabel: '流程', title: '合同初审' }),
          upper({
            key: 'bundled:office-pptx',
            name: 'office-pptx',
            description: '做 PPT',
            source: 'bundled',
            version: '',
            off: true,
            resource: 'skill:bundled.office-pptx',
          }),
        ],
      }),
      [`POST ${B}/platform-skills/disable`]: new Response(null, { status: 204 }),
      [`POST ${B}/platform-skills/enable`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<SkillsPage />);
    const company = await rowOf('合同初审');
    expect(company).toHaveTextContent('企业 · 流程 · 2.0.0');
    expect(within(company).getByText('全体成员')).toBeInTheDocument();
    await openMenu('合同初审');
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
      '下架',
      '取消默认安装',
      '设置使用范围',
      '改分类',
    ]);
    await userEvent.keyboard('{Escape}');
    await manage('合同初审', '下架');
    await userEvent.click((await screen.findAllByRole('button', { name: '下架' })).at(-1)!);
    await waitFor(() =>
      expect(calls.find('POST', `${B}/platform-skills/disable`)[0]?.body).toEqual({ key: 'platform:pk1' }),
    );
    await manage('office-pptx', '上架');
    const dialog = await screen.findByRole('dialog', { name: /上架/ });
    await userEvent.click(within(dialog).getByRole('checkbox'));
    await userEvent.click(within(dialog).getByRole('button', { name: '上架' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/platform-skills/enable`)[0]?.body).toEqual({
        key: 'bundled:office-pptx',
        default_install: true,
      }),
    );
    await openDetailOf('office-pptx');
    expect(await screen.findByText('内置技能，产品自带')).toBeInTheDocument();
  });

  it('收窄了的写明给了几个对象；改使用范围时带上现在选的对象', async () => {
    const calls = api({
      [`GET ${B}/platform-skills`]: jsonResponse({ skills: [upper({ narrowed: true })] }),
      [`GET ${B}/grants`]: jsonResponse([
        { subject: 'user:u1', resource: 'skill:pk1', action: 'use' },
        { subject: 'user:u1', resource: 'skill:other', action: 'use' },
      ]),
      [`GET ${B}/departments`]: jsonResponse([]),
      [`GET ${B}/groups`]: jsonResponse([]),
      [`PUT ${B}/platform-skills/users`]: jsonResponse({ key: 'platform:pk1', narrowed: true }),
    });
    renderWithApp(<SkillsPage />);
    expect(within(await rowOf('company-style')).getByText('1 个对象')).toBeInTheDocument();
    await openMenu('company-style');
    await userEvent.click(await screen.findByRole('menuitem', { name: '设置使用范围' }));
    const dialog = await screen.findByRole('dialog', { name: /给谁用/ });
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('PUT', `${B}/platform-skills/users`)[0]?.body).toEqual({
        key: 'platform:pk1',
        subjects: ['user:u1'],
      }),
    );
  });

  it('空间技能被同名的企业技能顶掉时写明没生效', async () => {
    api({ [`GET ${B}/skills`]: jsonResponse({ skills: [raw({ inactive: 'name_taken' })] }) });
    renderWithApp(<SkillsPage />);
    expect(
      within(await rowOf('weekly-report')).getByText('被同名的企业技能顶掉，没生效'),
    ).toBeInTheDocument();
  });
});

describe('技能的环境变量', () => {
  it('列表提示还没填的必填环境变量；详情里填写，只交改了的项，值不回显', async () => {
    const calls = api({
      [`GET ${B}/skills/sk_1`]: jsonResponse({ ...raw({}), releases: [] }),
      [`PUT ${B}/skills/sk_1/env`]: jsonResponse(raw({ envFilled: ['REPORT_API_KEY'] })),
    });
    renderWithApp(<SkillsPage />);
    const row = await rowOf('weekly-report');
    expect(within(row).getByText('还没填环境变量 REPORT_API_KEY')).toBeInTheDocument();
    await openDetailOf('weekly-report');
    const drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByText('未填')).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('button', { name: '填写环境变量' }));
    const dialog = await screen.findByRole('dialog', { name: /的环境变量/ });
    await userEvent.type(within(dialog).getByLabelText('REPORT_API_KEY'), 'sk-live-123456');
    // 允许发往的域名：填了就由出网代理代填，凭据不进沙箱
    await userEvent.type(within(dialog).getByLabelText('REPORT_API_KEY 允许发往'), 'API.report.example.com');
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('PUT', `${B}/skills/sk_1/env`)[0]?.body).toEqual({
        values: { REPORT_API_KEY: 'sk-live-123456' },
        hosts: { REPORT_API_KEY: ['api.report.example.com'] },
      }),
    );
  });
});

describe('空间技能给谁用', () => {
  it('列表写明给谁用；详情里改，整体换掉「可用」一档的对象', async () => {
    const calls = api({
      [`GET ${B}/grants`]: jsonResponse([
        { subject: 'role:editor', resource: 'skill:sk_1', action: 'use' },
        { subject: 'user:u1', resource: 'skill:sk_2', action: 'owner' },
      ]),
      [`GET ${B}/skills/sk_1`]: jsonResponse({ ...raw({}), releases: [] }),
      [`PUT ${B}/grants/users`]: jsonResponse({ resource: 'skill:sk_1', subjects: [] }),
    });
    renderWithApp(<SkillsPage />);
    expect(within(await rowOf('weekly-report')).getByText('全体成员')).toBeInTheDocument();
    expect(within(await rowOf('contract-review')).getByText('只有管理员')).toBeInTheDocument();
    await openDetailOf('weekly-report');
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(await within(drawer).findByRole('button', { name: '修改' }));
    const dialog = await screen.findByRole('dialog', { name: /给谁用/ });
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('PUT', `${B}/grants/users`)[0]?.body).toEqual({
        resource: 'skill:sk_1',
        subjects: ['role:editor'],
      }),
    );
  });
});
