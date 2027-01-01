import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { jsonResponse, ME, renderWithApp, routeFetch } from '../../test/render';
import { useState } from 'react';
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

const shelved = (over: Record<string, unknown>) => ({
  key: 'workspace:s1',
  name: 'contract-review',
  description: '逐条核对合同',
  source: 'workspace',
  version: '2.0.0',
  category: '',
  installed: false,
  userInvocable: true,
  inactive: null,
  ...over,
});

const MARKET = [
  shelved({
    key: 'bundled:office-docx',
    name: 'office-docx',
    description: '处理 Word 文档',
    source: 'bundled',
    version: '',
    category: '办公',
    installed: true,
  }),
  shelved({}),
  shelved({
    key: 'workspace:s2',
    name: 'sop-6933caea',
    title: '报销审核',
    kindLabel: 'SOP',
    category: '财务',
    installed: true,
  }),
  shelved({ key: 'workspace:s3', name: 'auto-only', installed: true, userInvocable: false }),
];

function api(extra = {}) {
  return routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    [`GET ${B}/me/skills/market`]: jsonResponse({ skills: MARKET }),
    [`GET ${B}/me/skills/market/content`]: jsonResponse({ content: '# 处理 Word\n先读原文' }),
    [`GET ${B}/me/skills`]: jsonResponse({ skills: MINE }),
    ...extra,
  });
}

const card = async (name: string) => screen.findByRole('article', { name });
const names = () => screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'));
const INSTALLED = '/skills?tab=installed';

function ChatProbe() {
  const state = useLocation().state as { mentions?: unknown } | null;
  return <p>新对话 {JSON.stringify(state?.mentions)}</p>;
}

async function choose(name: string, item: string) {
  await userEvent.click(within(await card(name)).getByRole('button', { name: /更多/ }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
}

describe('技能页「技能市场」', () => {
  it('默认打开我的技能，切换市场后已安装单独成组，两个页签都没有图钉', async () => {
    api();
    renderWithApp(<SkillsPage />, { route: '/skills' });
    await card('my-notes');
    expect(screen.getByRole('tab', { name: '我的技能' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('article', { name: 'contract-review' })).toBeNull();
    expect(screen.queryByRole('button', { name: /固定/ })).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: '技能市场' }));
    const installed = screen.getByRole('region', { name: '已安装' });
    expect(within(installed).getByRole('article', { name: '报销审核' })).toBeInTheDocument();
    expect(within(installed).queryByRole('article', { name: 'contract-review' })).toBeNull();
    expect(screen.queryByRole('button', { name: /固定/ })).toBeNull();
  });

  it('自动调用的个人技能说明用途，不显示手动使用按钮', async () => {
    api({
      [`GET ${B}/me/skills`]: jsonResponse({ skills: [mine({ published: { userInvocable: false } })] }),
    });
    renderWithApp(<SkillsPage />, { route: '/skills' });
    const auto = await card('my-notes');
    expect(auto).toHaveTextContent('智能体按需要自己用');
    expect(within(auto).queryByRole('button', { name: /^使用/ })).toBeNull();
  });

  it('每张卡片右下角都有一个按钮：没装的「安装」，装了的「使用」，不能点名的是点不了的「已安装」；自己的不在', async () => {
    const calls = api({ [`PUT ${B}/me/skills/market`]: new Response(null, { status: 204 }) });
    renderWithApp(<SkillsPage />, { route: '/skills?tab=market' });
    const contract = await card('contract-review');
    expect(names()).toEqual(['contract-review', 'office-docx', '报销审核', 'auto-only']);
    expect(contract).toHaveTextContent('空间提供 · 2.0.0');
    expect(await card('报销审核')).toHaveTextContent('空间提供 · SOP');
    expect(within(await card('office-docx')).getByRole('button', { name: /^使用/ })).toBeEnabled();
    expect(within(await card('auto-only')).getByRole('button', { name: '已安装' })).toBeDisabled();
    await userEvent.click(within(contract).getByRole('button', { name: '安装「contract-review」' }));
    await waitFor(() =>
      expect(calls.find('PUT', `${B}/me/skills/market`)[0]?.body).toEqual({
        key: 'workspace:s1',
        installed: true,
      }),
    );
    expect(await screen.findByText('已安装，新开的对话里就能用')).toBeInTheDocument();
  });

  it('按分类筛；搜得到标题；原来「可以用的」的地址照旧打开这一页', async () => {
    api();
    renderWithApp(<SkillsPage />, { route: '/skills?tab=available' });
    await card('contract-review');
    await userEvent.click(screen.getByRole('button', { name: '财务' }));
    expect(names()).toEqual(['报销审核']);
    await userEvent.click(screen.getByRole('button', { name: '全部' }));
    await userEvent.type(screen.getByPlaceholderText('搜索技能'), '报销');
    expect(names()).toEqual(['报销审核']);
  });

  it('「使用」：进新对话，输入框里已经点名；有标题的（SOP 的内部名是自动生成的）胶囊写标题，id 仍是内部名', async () => {
    api();
    renderWithApp(<SkillsPage />, { route: '/skills', extraRoutes: { chat: <ChatProbe /> } });
    await userEvent.click(within(await card('报销审核')).getByRole('button', { name: '使用「报销审核」' }));
    expect(
      await screen.findByText('新对话 [{"type":"skill","id":"sop-6933caea","name":"报销审核"}]'),
    ).toBeInTheDocument();
  });

  it('图标块的颜色：内置的按用途（Word 蓝），别的按名字取色；点名字看说明和 SKILL.md 正文', async () => {
    api();
    renderWithApp(<SkillsPage />, { route: '/skills?tab=market' });
    const mark = (item: HTMLElement) => item.querySelector('.kw-cap-card-mark');
    expect(mark(await card('office-docx'))).toHaveClass('kw-id-mark', 'is-blue');
    expect(mark(await card('contract-review'))).toHaveClass(`is-${hueOf('contract-review')}`);
    await userEvent.click(screen.getByRole('button', { name: 'office-docx' }));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText('处理 Word 文档')).toBeInTheDocument();
    expect(within(sheet).getByText('办公')).toBeInTheDocument();
    expect(await within(sheet).findByLabelText('SKILL.md 正文')).toHaveTextContent('先读原文');
  });
});

describe('技能页「我的技能」', () => {
  it('装了的在前、自己的在后；空间给的「…」里只有卸载', async () => {
    const calls = api({ [`PUT ${B}/me/skills/market`]: new Response(null, { status: 204 }) });
    renderWithApp(<SkillsPage />, { route: INSTALLED });
    expect(await card('my-notes')).toHaveTextContent(/自己的 · 1\.0\.0 · .*更新/);
    expect(names()).toEqual([
      'office-docx',
      '报销审核',
      'auto-only',
      'my-notes',
      'summary',
      'tender-diff',
      'weekly',
    ]);
    await userEvent.click(within(await card('office-docx')).getByRole('button', { name: /更多/ }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['卸载']);
    await userEvent.click(screen.getByRole('menuitem', { name: '卸载' }));
    await waitFor(() =>
      expect(calls.find('PUT', `${B}/me/skills/market`)[0]?.body).toEqual({
        key: 'bundled:office-docx',
        installed: false,
      }),
    );
  });

  it('自己的写明没生效的原因与提交进度；没生效的不放「使用」', async () => {
    api();
    renderWithApp(<SkillsPage />, { route: '/skills?tab=mine' });
    const shadowed = await card('summary');
    expect(within(shadowed).getByText('没生效')).toBeInTheDocument();
    expect(within(shadowed).getByText('有同名的空间技能或企业技能，对话里用的是那一份')).toBeInTheDocument();
    expect(within(shadowed).queryByRole('button', { name: /^使用/ })).toBeNull();
    expect(await card('tender-diff')).toHaveTextContent('和已有技能重复');
    expect(await card('weekly')).toHaveTextContent('已提交，等管理员审核');
  });

  it('自己的在「…」里停用；停用了的主按钮是「启用」', async () => {
    const calls = api({
      [`GET ${B}/me/skills`]: jsonResponse({
        skills: [mine({}), mine({ id: 'p5', name: 'old', enabled: false })],
      }),
      [`POST ${B}/me/skills/p1/disable`]: jsonResponse(mine({ enabled: false })),
      [`POST ${B}/me/skills/p5/enable`]: jsonResponse(mine({ id: 'p5' })),
    });
    renderWithApp(<SkillsPage />, { route: INSTALLED });
    await choose('my-notes', '停用');
    await waitFor(() => expect(calls.find('POST', `${B}/me/skills/p1/disable`)).toHaveLength(1));
    const old = await card('old');
    expect(old).toHaveTextContent('已停用');
    await userEvent.click(within(old).getByRole('button', { name: '启用「old」' }));
    await waitFor(() => expect(calls.find('POST', `${B}/me/skills/p5/enable`)).toHaveLength(1));
  });

  it('「添加技能」里上传，自动回到「我的技能」', async () => {
    const calls = api({ [`POST ${B}/me/skills`]: jsonResponse(mine({ id: 'p9' }), 201) });
    renderWithApp(<SkillsPage />, { route: '/skills?tab=market' });
    await card('contract-review');
    await userEvent.click(screen.getByRole('button', { name: '添加技能' }));
    expect(await screen.findByRole('menuitem', { name: '上传技能包' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    const zip = new File([new Uint8Array([80, 75, 3, 4])], 'skill.zip', { type: 'application/zip' });
    fireEvent.change(screen.getAllByLabelText('选择技能包')[0]!, { target: { files: [zip] } });
    await waitFor(() => expect(calls.find('POST', `${B}/me/skills`)).toHaveLength(1));
    expect(await screen.findByText('已上传，新对话里就能用了')).toBeInTheDocument();
    expect(await card('my-notes')).toBeInTheDocument();
  });

  it('提交给空间带上附言；待审的可以撤回、不能再提交', async () => {
    const calls = api({
      [`POST ${B}/me/skills/p1/submission`]: jsonResponse(submission({}), 201),
      [`DELETE ${B}/me/skills/p4/submission`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<SkillsPage />, { route: INSTALLED });
    await choose('my-notes', '提交给管理员审核');
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('给审核人的话'), '部门都用得上');
    await userEvent.click(within(dialog).getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/me/skills/p1/submission`)[0]?.body).toEqual({ note: '部门都用得上' }),
    );
    await userEvent.click(within(await card('weekly')).getByRole('button', { name: /更多/ }));
    expect(await screen.findByRole('menuitem', { name: '撤回提交' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '提交给管理员审核' })).toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: '撤回提交' }));
    await waitFor(() => expect(calls.find('DELETE', `${B}/me/skills/p4/submission`)).toHaveLength(1));
  });
});

describe('自己的技能详情', () => {
  it('看得到 SKILL.md 全文和文件清单，能下载技能包', async () => {
    const files = [
      { path: 'SKILL.md', size: 120, sha256: 'a' },
      { path: 'scripts/run.py', size: 2048, sha256: 'b' },
    ];
    api({
      [`GET ${B}/me/skills/p1`]: jsonResponse({
        ...mine({ published: { name: 'my-notes', description: '', version: '1.0.0', files } }),
        releases: [],
      }),
      [`GET ${B}/me/skills/p1/content`]: jsonResponse({ content: '# 步骤\n先查数据源' }),
    });
    renderWithApp(<SkillsPage />, { route: INSTALLED });
    await userEvent.click(within(await card('my-notes')).getByRole('button', { name: 'my-notes' }));
    expect(await screen.findByLabelText('SKILL.md 正文')).toHaveTextContent('先查数据源');
    expect(screen.getByText('scripts/run.py')).toBeInTheDocument();
    expect(screen.queryByText('变化')).toBeNull();
    expect(screen.getByRole('link', { name: /下载技能包/ })).toHaveAttribute(
      'href',
      `${B}/me/skills/p1/archive`,
    );
  });
});

describe('技能页给扩展留的位置', () => {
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

  it('卡片写扩展登记的类型和名字；「…」里扩展的动作拿得到类型，排在最前；详情里按类型放预览', async () => {
    const { register } = await import('../../slots/registry');
    const opened = vi.fn();
    register('skills.item.actions', {
      useActions: () => ({
        actionsOf: (skill) =>
          skill.kind === 'flow-test'
            ? [{ key: 'open', label: '打开编辑页', onClick: () => opened(skill.id) }]
            : [],
        dialog: <p>扩展的对话框</p>,
      }),
    });
    register('skills.kind.preview', {
      kind: 'flow-test',
      Component: ({ definition }) => <p>{`预览：${String(definition.title)}`}</p>,
    });
    api({
      [`GET ${B}/me/skills`]: jsonResponse({ skills: [kinded, mine({})] }),
      [`GET ${B}/me/skills/p9`]: jsonResponse({ ...kinded, releases: [] }),
    });
    renderWithApp(<SkillsPage />, { route: INSTALLED });
    expect(await card('合同初审')).toHaveTextContent('流程');
    expect(screen.getByText('扩展的对话框')).toBeInTheDocument();
    await userEvent.click(within(await card('合同初审')).getByRole('button', { name: /更多/ }));
    expect((await screen.findAllByRole('menuitem'))[0]).toHaveTextContent('打开编辑页');
    await userEvent.click(screen.getByRole('menuitem', { name: '打开编辑页' }));
    expect(opened).toHaveBeenCalledWith('p9');
    await userEvent.click(within(await card('合同初审')).getByRole('button', { name: '合同初审' }));
    expect(await screen.findByText('预览：合同初审')).toBeInTheDocument();
  });

  it('分出一组单独放一段、卡片灰字前加几个字；最后加的一块拿得到搜索的字', async () => {
    const { register } = await import('../../slots/registry');
    register('skills.mine.group', {
      useGroup: () => ({
        label: '自动学来的',
        note: '这一组的说明',
        ids: new Set(['p1', 'p4']),
        marks: (id: string) => (id === 'p1' ? ['自动学习', '最近自动更新'] : id === 'p4' ? ['自动学习'] : []),
      }),
    });
    register('skills.mine.extra', {
      Component: ({ keyword }) => <p>{`扩展的一块：${keyword || '没搜'}`}</p>,
    });
    api();
    renderWithApp(<SkillsPage />, { route: INSTALLED });
    const learned = await screen.findByRole('region', { name: '自动学来的' });
    expect(within(learned).getByText('这一组的说明')).toBeInTheDocument();
    expect(
      within(learned)
        .getAllByRole('article')
        .map((item) => item.getAttribute('aria-label')),
    ).toEqual(['my-notes', 'weekly']);
    expect(
      within(await card('my-notes')).getByText(/^自动学习 · 最近自动更新 · 1\.0\.0/),
    ).toBeInTheDocument();
    expect(await card('summary')).toHaveTextContent('自己的 · ');
    expect(screen.getByText('扩展的一块：没搜')).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText('搜索技能'), '纪要');
    expect(screen.getByText('扩展的一块：纪要')).toBeInTheDocument();
  });

  it('「添加」菜单里扩展的项排在上传前面，点了可以弹自己的对话框', async () => {
    const { register } = await import('../../slots/registry');
    register('skills.add', {
      label: '创建技能',
      useAdd: () => {
        const [open, setOpen] = useState(false);
        return { onSelect: () => setOpen(true), dialog: open ? <p>创建技能的对话框</p> : null };
      },
    });
    api();
    renderWithApp(<SkillsPage />, { route: '/skills?tab=market' });
    await userEvent.click(await screen.findByRole('button', { name: '添加技能' }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
      '创建技能',
      '上传技能包',
    ]);
    await userEvent.click(screen.getByRole('menuitem', { name: '创建技能' }));
    expect(await screen.findByText('创建技能的对话框')).toBeInTheDocument();
  });
});
