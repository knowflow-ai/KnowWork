import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { jsonResponse, ME, renderWithApp, routeFetch } from '../../test/render';
import { useLocation } from 'react-router';
import { hueOf } from '../../ui/identity';
import SkillsPage from './SkillsPage';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/workspaces/default';

const mine = (over: Record<string, unknown>) => ({
  id: 'p1',
  scope: 'personal',
  name: 'my-notes',
  description: '整理会议纪要',
  status: 'published',
  enabled: true,
  draftRevision: 1,
  hasUnpublishedChanges: false,
  publishedVersion: '1.0.0',
  draft: null,
  published: null,
  updatedAt: '2026-10-29T08:00:00+00:00',
  submission: null,
  inactive: null,
  ...over,
});

const submission = (over: Record<string, unknown>) => ({
  id: 'sub1',
  skillId: 'p1',
  name: 'my-notes',
  version: '1.0.0',
  note: '',
  submittedBy: 'u1',
  status: 'pending',
  reviewNote: '',
  createdAt: '2026-10-29T08:00:00+00:00',
  ...over,
});

const MINE = [
  mine({}),
  mine({ id: 'p2', name: 'summary', inactive: 'name_taken' }),
  mine({
    id: 'p3',
    name: 'tender-diff',
    submission: submission({ skillId: 'p3', status: 'rejected', reviewNote: '和已有技能重复' }),
  }),
  mine({ id: 'p4', name: 'weekly', submission: submission({ skillId: 'p4' }) }),
];

function api(extra = {}) {
  return routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    [`GET ${B}/me/skills/available`]: jsonResponse({
      skills: [
        { name: 'contract-review', description: '逐条核对合同', source: 'workspace', version: '2.0.0' },
        { name: 'office-docx', description: '处理 Word 文档', source: 'bundled', version: '' },
        { name: 'my-notes', description: '整理会议纪要', source: 'personal', version: '1.0.0' },
        {
          name: 'sop-6933caea',
          description: '按步骤处理报销单',
          source: 'personal',
          version: '1.0.0',
          title: '报销审核',
        },
      ],
    }),
    [`GET ${B}/me/skills`]: jsonResponse({ skills: MINE }),
    ...extra,
  });
}

// 一个技能一张卡片（ui/CapabilityCard，按名字找）
const rowOf = async (name: string) => screen.findByRole('article', { name });

describe('技能页（使用端）', () => {
  it('「可以用的」按来源分组列出空间、自带、我的技能，卡片上写来源和版本；分组就是来源，不另设筛选', async () => {
    api();
    renderWithApp(<SkillsPage />, { route: '/skills' });
    expect(await rowOf('contract-review')).toHaveTextContent('空间 · v2.0.0');
    expect(
      within(screen.getByRole('region', { name: '内置' })).getByRole('article', { name: 'office-docx' }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: '我的' })).getByRole('article', { name: 'my-notes' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: '内置' })).not.toBeInTheDocument();
  });

  it('「在对话里用」：进新对话，输入框里已经点名这个技能（同问数「去问」，带着 mentions 进 /chat）', async () => {
    function ChatProbe() {
      const state = useLocation().state as { mentions?: unknown } | null;
      return <p>新对话 {JSON.stringify(state?.mentions)}</p>;
    }
    api();
    renderWithApp(<SkillsPage />, { route: '/skills', extraRoutes: { chat: <ChatProbe /> } });
    const card = await rowOf('office-docx');
    await userEvent.click(within(card).getByRole('button', { name: '在对话里用「office-docx」' }));
    expect(
      await screen.findByText('新对话 [{"type":"skill","id":"office-docx","name":"office-docx"}]'),
    ).toBeInTheDocument();
  });

  it('「在对话里用」有标题的技能（SOP 的内部名是自动生成的）：胶囊写标题，id 仍是内部名', async () => {
    function ChatProbe() {
      const state = useLocation().state as { mentions?: unknown } | null;
      return <p>新对话 {JSON.stringify(state?.mentions)}</p>;
    }
    api();
    renderWithApp(<SkillsPage />, { route: '/skills', extraRoutes: { chat: <ChatProbe /> } });
    const card = await rowOf('报销审核');
    await userEvent.click(within(card).getByRole('button', { name: '在对话里用「报销审核」' }));
    expect(
      await screen.findByText('新对话 [{"type":"skill","id":"sop-6933caea","name":"报销审核"}]'),
    ).toBeInTheDocument();
  });

  it('卡片的图标块有识别色：内置的按用途（Word 蓝），别的按名字取色（2026-12-11 用户看设计稿定）', async () => {
    api();
    renderWithApp(<SkillsPage />, { route: '/skills' });
    const mark = (card: HTMLElement) => card.querySelector('.kw-cap-card-mark');
    expect(mark(await rowOf('office-docx'))).toHaveClass('kw-id-mark', 'is-blue');
    expect(mark(await rowOf('my-notes'))).toHaveClass(`is-${hueOf('my-notes')}`);
    expect(mark(await rowOf('contract-review'))).toHaveClass(`is-${hueOf('contract-review')}`);
  });

  it('「我的技能」写明没生效的原因与提交进度', async () => {
    api();
    renderWithApp(<SkillsPage />, { route: '/skills?tab=mine' });
    const shadowed = await rowOf('summary');
    expect(within(shadowed).getByText('没生效')).toBeInTheDocument();
    expect(within(shadowed).getByText('有同名的空间技能或企业技能，对话里用的是那一份')).toBeInTheDocument();
    expect(await rowOf('tender-diff')).toHaveTextContent('和已有技能重复');
    expect(await rowOf('weekly')).toHaveTextContent('空间：待审核');
  });

  it('上传技能包：发到个人技能，提示上传即可用', async () => {
    const calls = api({ [`POST ${B}/me/skills`]: jsonResponse(mine({ id: 'p9' }), 201) });
    renderWithApp(<SkillsPage />, { route: '/skills?tab=mine' });
    await rowOf('my-notes');
    const zip = new File([new Uint8Array([80, 75, 3, 4])], 'skill.zip', { type: 'application/zip' });
    fireEvent.change(screen.getAllByLabelText('选择技能包')[0]!, { target: { files: [zip] } });
    await waitFor(() => expect(calls.find('POST', `${B}/me/skills`)).toHaveLength(1));
    expect(await screen.findByText('已上传，新对话里就能用了')).toBeInTheDocument();
  });

  it('提交到空间带上附言；待审的可以撤回', async () => {
    const calls = api({
      [`POST ${B}/me/skills/p1/submission`]: jsonResponse(submission({}), 201),
      [`DELETE ${B}/me/skills/p4/submission`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<SkillsPage />, { route: '/skills?tab=mine' });
    // 能提交的卡片上直接有「提交到空间」
    await userEvent.click(within(await rowOf('my-notes')).getByRole('button', { name: '提交到空间' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('给审核人的话'), '部门都用得上');
    await userEvent.click(within(dialog).getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/me/skills/p1/submission`)[0]?.body).toEqual({ note: '部门都用得上' }),
    );

    // 待审的：卡片上没有「提交到空间」，「…」里能撤回
    expect(
      within(await rowOf('weekly')).queryByRole('button', { name: '提交到空间' }),
    ).not.toBeInTheDocument();
    await userEvent.click(within(await rowOf('weekly')).getByRole('button', { name: /更多/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '撤回提交' }));
    await waitFor(() => expect(calls.find('DELETE', `${B}/me/skills/p4/submission`)).toHaveLength(1));
  });

  it('扩展登记的类型照常列出：卡片写它的名字、标类型，卡片上的扩展操作拿得到类型', async () => {
    const { register } = await import('../../slots/registry');
    register('skills.item.actions', {
      Component: ({ skill }) =>
        skill.kind === 'flow-test' ? <button type="button">{`打开 ${skill.name}`}</button> : null,
    });
    const kinded = {
      name: 'auto-1a2b3c4d',
      description: '逐份审采购合同',
      source: 'personal',
      version: '2',
      kindLabel: '流程',
      title: '合同初审',
    };
    api({
      [`GET ${B}/me/skills/available`]: jsonResponse({ skills: [kinded] }),
      [`GET ${B}/me/skills`]: jsonResponse({
        skills: [
          mine({
            id: 'p9',
            name: 'auto-1a2b3c4d',
            kindLabel: '流程',
            title: '合同初审',
            draft: { name: 'auto-1a2b3c4d', description: '', version: '2', kind: 'flow-test' },
          }),
        ],
      }),
    });
    const { unmount } = renderWithApp(<SkillsPage />, { route: '/skills' });
    expect(within(await rowOf('合同初审')).getByText(/流程/)).toBeInTheDocument();
    unmount();
    renderWithApp(<SkillsPage />, { route: '/skills?tab=mine' });
    const card = await rowOf('合同初审');
    expect(within(card).getByText(/流程/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '打开 auto-1a2b3c4d' })).toBeInTheDocument();
  });

  it('扩展的位置：「我的技能」下面扩展加的一块（拿得到搜索的字）、技能详情里按类型放的预览', async () => {
    const { register } = await import('../../slots/registry');
    register('skills.mine.extra', {
      Component: ({ keyword }) => <p>{`扩展的一块：${keyword || '没搜'}`}</p>,
    });
    register('skills.kind.preview', {
      kind: 'flow-test',
      Component: ({ definition }) => <p>{`预览：${String(definition.title)}`}</p>,
    });
    const kinded = mine({
      id: 'p9',
      name: 'auto-1a2b3c4d',
      kindLabel: '流程',
      title: '合同初审',
      draft: {
        name: 'auto-1a2b3c4d',
        description: '',
        version: '2',
        kind: 'flow-test',
        kindDefinition: { title: '合同初审' },
      },
    });
    api({
      [`GET ${B}/me/skills`]: jsonResponse({ skills: [kinded] }),
      [`GET ${B}/me/skills/p9`]: jsonResponse({ ...kinded, releases: [] }),
    });
    renderWithApp(<SkillsPage />, { route: '/skills?tab=mine' });
    expect(await screen.findByText('扩展的一块：没搜')).toBeInTheDocument();
    await userEvent.click(within(await rowOf('合同初审')).getByRole('button', { name: '合同初审' }));
    expect(await screen.findByText('预览：合同初审')).toBeInTheDocument();
  });

  it('扩展的位置：给「我的技能」分一组（分成两段、卡片灰字前加几个字）', async () => {
    const { register } = await import('../../slots/registry');
    register('skills.mine.group', {
      useGroup: () => ({
        label: '自动学来的',
        rest: '我建的',
        note: '这一组的说明',
        ids: new Set(['p1', 'p4']),
        marks: (id: string) => (id === 'p1' ? ['自动学习', '最近自动更新'] : id === 'p4' ? ['自动学习'] : []),
      }),
    });
    api();
    renderWithApp(<SkillsPage />, { route: '/skills?tab=mine' });
    const learned = await screen.findByRole('region', { name: '自动学来的' });
    const mine = screen.getByRole('region', { name: '我建的' });
    expect(within(learned).getByText('这一组的说明')).toBeInTheDocument();
    expect(
      within(learned)
        .getAllByRole('article')
        .map((card) => card.getAttribute('aria-label')),
    ).toEqual(['my-notes', 'weekly']);
    expect(
      within(mine)
        .getAllByRole('article')
        .map((card) => card.getAttribute('aria-label')),
    ).toEqual(['summary', 'tender-diff']);
    expect(within(await rowOf('my-notes')).getByText(/自动学习 · 最近自动更新 · /)).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.getAllByRole('region').map((section) => section.getAttribute('aria-label'))).toEqual([
      '我建的',
      '自动学来的',
    ]);
  });

  it('扩展的位置：上沿「上传技能包」旁边的按钮（例如「创建技能」），每张卡片上的操作（例如「修改」，带上技能名）', async () => {
    const { register } = await import('../../slots/registry');
    register('skills.actions', { children: <button type="button">创建技能</button> });
    register('skills.item.actions', {
      Component: ({ skill }) => <button type="button">{`修改 ${skill.name}`}</button>,
    });
    api();
    renderWithApp(<SkillsPage />, { route: '/skills?tab=mine' });
    expect(await screen.findByRole('button', { name: '创建技能' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /上传技能包/ })).toBeInTheDocument();
    expect(within(await rowOf('weekly')).getByRole('button', { name: '修改 weekly' })).toBeInTheDocument();
  });
});
