import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import MyPluginsPage from '../../plugins/PluginsPage';
import PluginsPage from './PluginsPage';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/workspaces/default';
const GOAL = {
  key: 'goal',
  name: '长任务目标',
  description: '把一件要做很久的事记成目标',
  category: '效率',
  source: 'builtin',
  detail: '适合要做很久的事。\n\n![示意图](docs/flow.png)\n\n**怎么用**',
  components: [
    {
      module: '@deepseek-ai/dsh-tool-goal',
      title: '目标管理工具',
      description: '让 AI 设置、查看和更新当前会话目标。',
    },
  ],
};
const SETTINGS = { allow_personal: true, blocked: [] };
const NO_UPLOADS = { plugins: [], member_plugins: [], settings: SETTINGS, cloud_available: true };
const SHARED = {
  id: 'pi_' + 'a'.repeat(32),
  name: 'expense-check',
  version: '1.2.0',
  description: '报销预审',
  scope: 'workspace',
  owner: '',
  mode: 'off',
  targets: ['cloud', 'device'],
  capabilities: ['network'],
  status: 'ready',
  reason: '',
  narrowed: false,
  grants: [],
  blocked: false,
  submitted: false,
};
const PERSONAL = {
  ...SHARED,
  id: 'pi_' + 'b'.repeat(32),
  name: 'my-weekly',
  version: '0.1.0',
  scope: 'personal',
  owner: 'u-alice',
  mode: 'optional',
  targets: ['cloud'],
  capabilities: ['fs', 'process'],
};
/** 管理页另外会拉的：成员名单（成员插件那一页显示谁装的）、「给谁用」的选项 */
const ADMIN_EXTRA = {
  [`GET ${B}/members`]: jsonResponse([]),
  [`GET ${B}/departments`]: jsonResponse({ departments: [] }),
  [`GET ${B}/groups`]: jsonResponse({ groups: [] }),
  [`GET ${B}/org/departments`]: jsonResponse({ departments: [] }),
};
const archive = () =>
  new File([new Uint8Array([31, 139, 8, 0])], 'expense-check-1.2.0.tgz', { type: 'application/gzip' });

describe('插件详情（照官方插件页：说明文档、组件清单、信息）', () => {
  it('预置：说明文档和组件随版本带着，图片只留说明文字', async () => {
    routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [{ ...GOAL, mode: 'on' }] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse(NO_UPLOADS),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('长任务目标')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: '长任务目标' }));
    const sheet = await screen.findByRole('dialog', { name: '长任务目标' });
    expect(within(sheet).getByText('适合要做很久的事。')).toBeInTheDocument();
    expect(within(sheet).getByText('示意图')).toBeInTheDocument();
    expect(within(sheet).queryByRole('img')).not.toBeInTheDocument();
    expect(within(sheet).getByText('目标管理工具')).toBeInTheDocument();
    expect(within(sheet).getByText('@deepseek-ai/dsh-tool-goal')).toBeInTheDocument();
    expect(within(sheet).getByText('已上架 · 默认安装')).toBeInTheDocument();
  });

  it('上传的：标题用作者写的，标题下写包名和版本，说明文档打开时再取', async () => {
    const calls = routeFetch({
      [`GET ${B}/me/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/me/plugins/uploads`]: jsonResponse({
        plugins: [
          {
            id: PERSONAL.id,
            name: 'my-weekly',
            version: '0.1.0',
            scope: 'personal',
            targets: ['cloud'],
            capabilities: ['fs'],
            enabled: true,
            title: '周报智能体',
            description: '把零散记录整理成周报',
            components: [
              { id: 'main', module: 'my-weekly', title: '周报智能体', description: '把零散记录整理成周报' },
            ],
          },
        ],
        can_install: true,
        cloud_available: true,
      }),
      [`GET ${B}/me/plugins/uploads/*/detail`]: jsonResponse({ detail: '# 用法\n\n写一句话就行' }),
    });
    renderWithApp(<MyPluginsPage />, { route: '/plugins?tab=installed' });
    // 插件页一个插件一张卡片，点名字打开详情
    const row = await screen.findByRole('article', { name: '周报智能体' });
    expect(within(row).getByText(/把零散记录整理成周报/)).toBeInTheDocument();
    expect(calls.find('GET', `${B}/me/plugins/uploads/${PERSONAL.id}/detail`)).toHaveLength(0);
    await userEvent.click(within(row).getByRole('button', { name: '周报智能体' }));
    const sheet = await screen.findByRole('dialog', { name: '周报智能体' });
    expect(within(sheet).getByText('my-weekly 0.1.0')).toBeInTheDocument();
    expect(await within(sheet).findByRole('heading', { name: '用法' })).toBeInTheDocument();
    expect(within(sheet).getByText('你自己装的，只有你能用')).toBeInTheDocument();
  });
});

describe('管理后台的插件页', () => {
  it('预置的和添加的在一个列表里，来源分得清；预置的改档、不能删，有设置的给「配置」', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({
        plugins: [
          { ...GOAL, mode: 'off' },
          { ...GOAL, key: 'web-search', name: '联网搜索', mode: 'optional' },
        ],
      }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [{ ...SHARED, source: 'npm' }] }),
      [`PUT ${B}/plugins/goal`]: jsonResponse({ ...GOAL, mode: 'optional' }),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('长任务目标')).closest('tr')!;
    expect(within(row).getByText('把一件要做很久的事记成目标')).toBeInTheDocument();
    expect(within(row).getByText('预置 · 效率')).toBeInTheDocument();
    expect(within(screen.getByText('expense-check').closest('tr')!).getByText(/^npm/)).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '删除' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '配置' })).not.toBeInTheDocument();
    const search = screen.getByText('联网搜索').closest('tr')!;
    // 状态只显示，改它是操作列里的动作；上架时当场选要不要默认安装
    expect(within(row).getByText('未上架')).toBeInTheDocument();
    expect(within(search).getByText('按需安装')).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /未上架/ })).not.toBeInTheDocument();
    await userEvent.click(within(search).getByRole('button', { name: /^管理「/ }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
      '下架',
      '设为默认安装',
      '默认固定到「插件」下方',
      '设置使用范围',
      '配置',
    ]);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '上架' }));
    const publish = await screen.findByRole('dialog', { name: '上架「长任务目标」' });
    expect(within(publish).getByRole('checkbox', { name: /默认安装/ })).not.toBeChecked();
    await userEvent.click(within(publish).getByRole('button', { name: '上架' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/goal`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/goal`)[0]?.body).toEqual({ mode: 'optional' });
    expect(await screen.findByText('已保存，新开的对话生效')).toBeInTheDocument();
  });

  it('上架时勾上默认安装：一次就替成员装好；没上架的行尾菜单里没有默认安装', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [{ ...SHARED, mode: 'off' }] }),
      [`PUT ${B}/plugins/uploads/*`]: jsonResponse(SHARED),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await screen.findByRole('menuitem', { name: '设置使用范围' });
    expect(screen.queryByRole('menuitem', { name: /默认安装/ })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '上架' }));
    const publish = await screen.findByRole('dialog');
    await userEvent.click(within(publish).getByRole('checkbox', { name: /默认安装/ }));
    await userEvent.click(within(publish).getByRole('button', { name: '上架' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)[0]?.body).toEqual({ mode: 'on' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it.each([
    [{ mode: 'optional' }, '默认固定到「插件」下方', true, /会同时设为默认安装/],
    [{ mode: 'on' }, '默认固定到「插件」下方', true, /不想要的可以自己取消/],
    [{ mode: 'on', pinned: true }, '取消默认固定', false, /自己固定过的成员还留着/],
  ])('%j 时「%s」：先说清影响，确认了才改', async (state, action, pinned, says) => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [{ ...SHARED, ...state }] }),
      [`PUT ${B}/plugins/uploads/*`]: jsonResponse(SHARED),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    expect(within(row).queryByText(/已固定/) !== null).toBe(!pinned);
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: action }));
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: action }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)[0]?.body).toEqual({ pinned });
  });

  it.each([
    ['optional', /^管理「/, '设为默认安装', 'on', /不想用的可以自己卸/],
    ['optional', '下架', '下架', 'off', /已经装了的成员也用不了/],
    ['on', /^管理「/, '取消默认安装', 'optional', /没有自己装过的成员就没有它了/],
    ['on', '下架', '下架', 'off', /已经装了的成员也用不了/],
  ])('状态是 %s 时点 %s 做「%s」：先说清影响谁，确认了才改', async (mode, button, action, wanted, says) => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [{ ...SHARED, mode }] }),
      [`PUT ${B}/plugins/uploads/*`]: jsonResponse(SHARED),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: button === '下架' ? /^管理「/ : button }));
    await userEvent.click(await screen.findByRole('menuitem', { name: action }));
    const ask = await screen.findByRole('dialog');
    expect(ask).toHaveTextContent(says);
    expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(0);
    await userEvent.click(within(ask).getByRole('button', { name: action }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)[0]?.body).toEqual({ mode: wanted });
  });

  it('按名字搜、按上架没上架筛', async () => {
    routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({
        plugins: [
          { ...GOAL, mode: 'on' },
          { ...GOAL, key: 'web-search', name: '联网搜索', mode: 'off' },
        ],
      }),
      [`GET ${B}/plugins/uploads`]: jsonResponse(NO_UPLOADS),
    });
    renderWithApp(<PluginsPage />);
    await screen.findByText('长任务目标');
    await userEvent.click(within(screen.getByRole('group', { name: '状态' })).getByRole('button'));
    await userEvent.click(await screen.findByRole('option', { name: '未上架' }));
    expect(screen.queryByText('长任务目标')).not.toBeInTheDocument();
    expect(screen.getByText('联网搜索')).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText('搜索插件'), 'WEB-');
    expect(screen.getByText('联网搜索')).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText('搜索插件'), '没有的');
    expect(screen.getByText('没有找到匹配的插件')).toBeInTheDocument();
  });

  it('没有权限、一个插件都没有时各有说明', async () => {
    routeFetch({
      [`GET ${B}/plugins`]: jsonResponse({ detail: '只有空间所有者和管理员能管理插件' }, 403),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ detail: '只有空间所有者和管理员能管理插件' }, 403),
    });
    const first = renderWithApp(<PluginsPage />);
    expect(await screen.findByText('没有权限')).toBeInTheDocument();
    first.unmount();
    vi.unstubAllGlobals();
    routeFetch({
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse(NO_UPLOADS),
    });
    renderWithApp(<PluginsPage />);
    expect(await screen.findByText(/还没有插件/)).toBeInTheDocument();
  });

  it('空间插件：上传时带上适用于，能删', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [SHARED] }),
      [`POST ${B}/plugins/uploads`]: jsonResponse(SHARED, 201),
      [`DELETE ${B}/plugins/uploads/*`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    expect(within(row).getByText('待确认')).toBeInTheDocument();
    expect(within(row).getByText('仅本机运行')).toBeInTheDocument();
    expect(within(row).getByText('全体成员')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '上传插件' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/没有容器隔离/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '上传' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('请先选一个 .tgz 或 .zip 压缩包');
    fireEvent.change(within(dialog).getByLabelText('选择插件压缩包'), { target: { files: [archive()] } });
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /员工电脑/ }));
    expect(within(dialog).queryByText(/没有容器隔离/)).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '上传' }));
    await waitFor(() => expect(calls.find('POST', `${B}/plugins/uploads`)).toHaveLength(1));
    expect(calls.find('POST', `${B}/plugins/uploads`)[0]?.query.get('targets')).toBe('cloud');

    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    await userEvent.click(await screen.findByRole('button', { name: '删除' }));
    await waitFor(() => expect(calls.find('DELETE', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(1));
  });

  it('两边都选、但不能给云端用的：说清只留了本机和原因，详情里也看得到', async () => {
    const solo = {
      ...SHARED,
      targets: ['device'],
      capabilities: ['fs', 'fs-write'],
      cloud_blockers: ['会直接往宿主的磁盘写文件'],
      notes: ['只改界面的插件装上没有效果'],
    };
    routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [solo] }),
      [`GET ${B}/plugins/uploads/*/detail`]: jsonResponse({ detail: '' }),
      [`POST ${B}/plugins/uploads`]: jsonResponse(solo, 201),
    });
    renderWithApp(<PluginsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '上传插件' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('选择插件压缩包'), { target: { files: [archive()] } });
    await userEvent.click(within(dialog).getByRole('button', { name: '上传' }));
    expect(await screen.findByText(/仅桌面端可用。会直接往宿主的磁盘写文件/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'expense-check' }));
    expect(await screen.findByText('不能给云端对话用')).toBeInTheDocument();
    expect(screen.getByText('只改界面的插件装上没有效果')).toBeInTheDocument();
  });

  it('从 npm 添加：填包名和版本，列表里看得到正在下载；没开沙箱的部署没有这个入口', async () => {
    const fetching = { ...SHARED, name: 'dsh-context', status: 'checking', fetching: true };
    const failed = {
      ...SHARED,
      id: 'pi_' + 'c'.repeat(32),
      update: { version: '2.0.0', status: 'failed', reason: '带了原生组件' },
    };
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({
        ...NO_UPLOADS,
        npm_available: true,
        plugins: [fetching, failed],
      }),
      [`POST ${B}/plugins/uploads/npm`]: jsonResponse(fetching, 202),
    });
    renderWithApp(<PluginsPage />);
    expect(await screen.findByText(/正在从 npm 下载/)).toBeInTheDocument();
    expect(screen.getAllByText('待检查')).toHaveLength(2);
    expect(screen.getByText(/新版本 2.0.0 没通过.*带了原生组件/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '从 npm 添加' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: '添加' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('包名和版本都要填');
    await userEvent.type(within(dialog).getByLabelText('包名'), 'dsh-context');
    await userEvent.type(within(dialog).getByLabelText('版本'), '0.98.0');
    await userEvent.click(within(dialog).getByRole('button', { name: '添加' }));
    await waitFor(() => expect(calls.find('POST', `${B}/plugins/uploads/npm`)).toHaveLength(1));
    expect(calls.find('POST', `${B}/plugins/uploads/npm`)[0]?.body).toEqual({
      name: 'dsh-context',
      version: '0.98.0',
    });
  });

  it('空间插件的给谁用带档位：全体成员默认使用，可以给对象更高的档，保存时整体交给后端', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [SHARED] }),
      [`PUT ${B}/plugins/uploads/*`]: jsonResponse({
        ...SHARED,
        grants: [{ subject: 'role:editor', action: 'owner' }],
      }),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '设置使用范围' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByText('全体成员').length).toBeGreaterThan(0);
    expect(within(dialog).getByText(/编辑：能改共享数据/)).toBeInTheDocument();
    const everyone = within(dialog)
      .getByText('全体成员', { selector: '.kw-tiered-users-name' })
      .closest('li')!;
    await userEvent.click(within(everyone).getByRole('button'));
    await userEvent.click(await screen.findByRole('option', { name: '管理（审批）' }));
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)[0]?.body).toEqual({
      grants: [{ subject: 'role:editor', action: 'owner' }],
    });
  });

  it('选了全体成员，部门照样能单独选来给更高的档（全体成员使用 + 财务部编辑）', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/departments`]: jsonResponse([{ id: 'd1', name: '财务部' }]),
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [SHARED] }),
      [`PUT ${B}/plugins/uploads/*`]: jsonResponse(SHARED),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '设置使用范围' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: '全体成员' }));
    const tree = await screen.findByRole('tree', { name: '给谁用' });
    const finance = await within(tree).findByRole('button', { name: '财务部' });
    expect(finance).not.toBeDisabled();
    expect(within(finance.closest('li') as HTMLElement).queryByText('已包含')).not.toBeInTheDocument();
    await userEvent.click(finance);
    await userEvent.keyboard('{Escape}');
    const dept = within(dialog).getByText('财务部', { selector: '.kw-tiered-users-name' }).closest('li')!;
    await userEvent.click(within(dept).getByRole('button'));
    await userEvent.click(await screen.findByRole('option', { name: /^编辑/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)[0]?.body).toEqual({
      grants: [
        { subject: 'role:editor', action: 'use' },
        { subject: 'dept:d1', action: 'edit' },
      ],
    });
  });

  it('预置插件也有给谁用（同空间插件，只有使用一档，不显示定档）', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({
        plugins: [
          { ...GOAL, mode: 'on', narrowed: true, grants: [{ subject: 'user:u-alice', action: 'use' }] },
        ],
      }),
      [`GET ${B}/plugins/uploads`]: jsonResponse(NO_UPLOADS),
      [`PUT ${B}/plugins/goal`]: jsonResponse({ ...GOAL, mode: 'on' }),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('长任务目标')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '设置使用范围' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('.kw-tiered-users')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/goal`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/goal`)[0]?.body).toEqual({
      grants: [{ subject: 'user:u-alice', action: 'use' }],
    });
  });

  it('上传被拒时把原因留在对话框里', async () => {
    routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse(NO_UPLOADS),
      [`POST ${B}/plugins/uploads`]: jsonResponse(
        { detail: '这不是 DSH 的插件包：package.json 里没有 dsh.bundle.patch' },
        422,
      ),
    });
    renderWithApp(<PluginsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '上传插件' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('选择插件压缩包'), { target: { files: [archive()] } });
    await userEvent.click(within(dialog).getByRole('button', { name: '上传' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('这不是 DSH 的插件包');
  });

  it('改空间插件的分类：点已有的或自己填，保存交给后端', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [{ ...GOAL, mode: 'on' }] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [SHARED] }),
      [`PUT ${B}/plugins/uploads/*`]: jsonResponse(SHARED),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '改分类' }));
    const dialog = await screen.findByRole('dialog', { name: '「expense-check」的分类' });
    await userEvent.click(within(dialog).getByRole('button', { name: '效率' }));
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/uploads/${SHARED.id}`)[0]?.body).toEqual({ category: '效率' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('成员自己装的：看得到谁装了什么，能不许自己装、按包名加进禁用清单；没有等审核的不放那一块', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/members`]: jsonResponse([{ user_id: 'u-alice', name: '王芳', role: 'editor' }]),
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({
        ...NO_UPLOADS,
        settings: { allow_personal: true, blocked: ['dsh-old'] },
        member_plugins: [PERSONAL],
      }),
      [`PUT ${B}/plugins/settings`]: jsonResponse(SETTINGS),
    });
    renderWithApp(<PluginsPage />);
    await userEvent.click(await screen.findByRole('tab', { name: '安装策略' }));
    const row = (await screen.findByText('my-weekly')).closest('tr')!;
    expect(within(row).getByText('用到文件接口、执行命令')).toBeInTheDocument();
    expect(await within(row).findByText('王芳')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '待审核' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('switch', { name: '允许成员自己安装插件' }));
    const saved = () => calls.find('PUT', `${B}/plugins/settings`);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]?.body).toEqual({ allow_personal: false, blocked: ['dsh-old'] });
    await userEvent.click(within(row).getByRole('button', { name: '加进禁用清单' }));
    await userEvent.click(screen.getAllByRole('button', { name: '加进禁用清单' }).at(-1)!);
    await waitFor(() => expect(saved()).toHaveLength(2));
    expect(saved()[1]?.body).toMatchObject({ blocked: ['dsh-old', 'my-weekly'] });
    // 清单里没人装着的，在「编辑」里加、删
    await userEvent.click(screen.getByRole('button', { name: '编辑（1）' }));
    const dialog = await screen.findByRole('dialog', { name: '禁用清单' });
    expect(within(dialog).getByText('dsh-old')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByRole('textbox'), 'dsh-bad{Enter}');
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(saved()).toHaveLength(3));
    expect(saved()[2]?.body).toMatchObject({ blocked: ['dsh-old', 'dsh-bad'] });
  });

  it('等审核的单独排在最前、页签标出个数；通过时当场定要不要默认安装', async () => {
    const submitted = {
      ...PERSONAL,
      id: 'pi_' + 'c'.repeat(32),
      name: 'team-expense',
      title: '部门报销台账',
      submitted: true,
    };
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, member_plugins: [PERSONAL, submitted] }),
      [`POST ${B}/plugins/uploads/*/adopt`]: jsonResponse(SHARED, 201),
    });
    renderWithApp(<PluginsPage />);
    await userEvent.click(await screen.findByRole('tab', { name: '发布审核（1 个待审核）' }));
    const waiting = await screen.findByRole('region', { name: '待审核' });
    expect(within(waiting).getByText('部门报销台账')).toBeInTheDocument();
    expect(within(waiting).queryByText('my-weekly')).not.toBeInTheDocument();
    await userEvent.click(within(waiting).getByRole('button', { name: '通过并上架' }));
    // 对话框写作者写的标题，不写内部包名；默认安装不替审核人勾
    const ask = await screen.findByRole('dialog', { name: '通过并上架「部门报销台账」' });
    expect(within(ask).getByRole('checkbox', { name: /默认安装/ })).not.toBeChecked();
    expect(ask).not.toHaveTextContent('它现在是默认安装');
    expect(calls.find('POST', `${B}/plugins/uploads/${submitted.id}/adopt`)).toHaveLength(0);
    await userEvent.click(within(ask).getByRole('button', { name: '通过并上架' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/plugins/uploads/${submitted.id}/adopt`)[0]?.body).toEqual({
        default_install: false,
      }),
    );
  });

  it('通过的是已有插件的新版本：原来默认安装的写明不勾会取消，勾上就照旧', async () => {
    const submitted = { ...PERSONAL, name: SHARED.name, title: '报销预审', submitted: true };
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({
        ...NO_UPLOADS,
        plugins: [{ ...SHARED, mode: 'on' }],
        member_plugins: [submitted],
      }),
      [`POST ${B}/plugins/uploads/*/adopt`]: jsonResponse(SHARED, 201),
    });
    renderWithApp(<PluginsPage />, { route: '/admin/plugins?tab=members' });
    const waiting = await screen.findByRole('region', { name: '待审核' });
    await userEvent.click(within(waiting).getByRole('button', { name: '通过并上架' }));
    const ask = await screen.findByRole('dialog', { name: '通过并上架「报销预审」' });
    expect(ask).toHaveTextContent('它现在是默认安装。不勾就取消');
    await userEvent.click(within(ask).getByRole('checkbox', { name: /默认安装/ }));
    expect(ask).not.toHaveTextContent('不勾就取消');
    await userEvent.click(within(ask).getByRole('button', { name: '通过并上架' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/plugins/uploads/${submitted.id}/adopt`)[0]?.body).toEqual({
        default_install: true,
      }),
    );
  });

  it('成员提交上来的也能退回：必须写原因（提交人看得到），退回过的写明', async () => {
    const submitted = {
      ...PERSONAL,
      id: 'pi_' + 'c'.repeat(32),
      name: 'team-expense',
      title: '部门报销台账',
      submitted: true,
    };
    const rejected = { ...PERSONAL, title: '周报', rejection: '重复' };
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, member_plugins: [rejected, submitted] }),
      [`POST ${B}/plugins/uploads/*/reject`]: jsonResponse({
        ...submitted,
        submitted: false,
        rejection: '先合并',
      }),
    });
    renderWithApp(<PluginsPage />, { route: '/admin/plugins?tab=members' });
    await screen.findByText('部门报销台账');
    await userEvent.click(screen.getByRole('tab', { name: '安装策略' }));
    const own = screen.getByRole('region', { name: '成员自己装的' });
    expect(within(own).getByText(/提交已退回/)).toBeInTheDocument();
    expect(within(own).queryByRole('button', { name: '退回' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /发布审核/ }));
    const waiting = screen.getByRole('region', { name: '待审核' });
    await userEvent.click(within(waiting).getByRole('button', { name: '退回' }));
    const dialog = await screen.findByRole('dialog', { name: '退回「部门报销台账」' });
    await userEvent.click(within(dialog).getByRole('button', { name: '退回' }));
    expect(await within(dialog).findByText('请写退回的原因')).toBeInTheDocument();
    expect(calls.find('POST', `${B}/plugins/uploads/${submitted.id}/reject`)).toHaveLength(0);
    await userEvent.type(within(dialog).getByLabelText('原因'), ' 先合并 ');
    await userEvent.click(within(dialog).getByRole('button', { name: '退回' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/plugins/uploads/${submitted.id}/reject`)).toHaveLength(1),
    );
    expect(calls.find('POST', `${B}/plugins/uploads/${submitted.id}/reject`)[0]?.body).toEqual({
      reason: '先合并',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});

describe('上传的插件的试装结果', () => {
  it('只对已上架且可用的整页显示设置侧栏入口', async () => {
    const app = { ...SHARED, page: { client: { places: ['page'] } }, trial_passed: false };
    routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({
        ...NO_UPLOADS,
        plugins: [
          app,
          { ...app, id: 'pi_b', title: '待检查', mode: 'on', targets: ['cloud'] },
          { ...app, id: 'pi_c', title: '本机工具', mode: 'on', targets: ['device'] },
          { ...app, id: 'pi_d', title: '试装失败', mode: 'on', status: 'failed' },
        ],
      }),
    });
    renderWithApp(<PluginsPage />);
    const link = await screen.findByRole('link', { name: '设置侧栏入口' });
    expect(link.closest('tr')).toHaveTextContent('本机工具');
    expect(link).toHaveAttribute('href', '/admin/sidebar-menu');
  });

  it('管理页：正在试装的、没通过的在名字下面写明，详情里有试装结果和新增的工具；试装中隔一会儿刷新', async () => {
    const passed = {
      ...SHARED,
      id: 'pi_' + 'c'.repeat(32),
      name: 'stamp',
      trial_passed: true,
      tools: ['kw_stamp', 'stamp_confirm'],
      title: '盖章台',
      capabilities: ['official-config'],
      page: { client: { places: ['pane'], ignored: [], hosts: ['api.example.com'] }, methods: ['confirm'] },
    };
    const failed = {
      ...SHARED,
      id: 'pi_' + 'd'.repeat(32),
      name: 'broken',
      status: 'failed',
      reason: '激活失败：缺依赖',
    };
    const checking = { ...SHARED, status: 'checking' };
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: () =>
        jsonResponse({ ...NO_UPLOADS, plugins: [checking, passed, failed] }),
      [`GET ${B}/plugins/uploads/*/detail`]: jsonResponse({ detail: '' }),
    });
    renderWithApp(<PluginsPage />);
    const row = (name: string) => screen.getByText(name).closest('tr')!;
    expect(
      await within(await waitFor(() => row('expense-check'))).findByText(/正在试装/),
    ).toBeInTheDocument();
    expect(within(row('broken')).getByText('没通过检查，不会生效：激活失败：缺依赖')).toBeInTheDocument();
    expect(within(row('盖章台')).queryByText(/试装/)).not.toBeInTheDocument();
    await waitFor(() => expect(calls.find('GET', `${B}/plugins/uploads`).length).toBeGreaterThan(1), {
      timeout: 4000,
    });

    await userEvent.click(within(row('盖章台')).getByRole('button', { name: '盖章台' }));
    const sheet = await screen.findByRole('dialog', { name: '盖章台' });
    expect(within(sheet).getByText('stamp 1.2.0')).toBeInTheDocument();
    expect(within(sheet).getByText('通过')).toBeInTheDocument();
    expect(within(sheet).getByText('kw_stamp、stamp_confirm')).toBeInTheDocument();
    // 页面占哪、能调什么、连哪：审批时看得到；有自己的设置页也写明
    expect(within(sheet).getByText('对话右侧')).toBeInTheDocument();
    expect(within(sheet).getByText('confirm')).toBeInTheDocument();
    expect(within(sheet).getByText('api.example.com')).toBeInTheDocument();
    expect(within(sheet).getByText(/有自己的设置/)).toBeInTheDocument();
  });
});

describe('历史插件的网页端状态与重新试装', () => {
  it('旧包就绪但未试装，确认后保留当前版本，试装通过后刷新可用状态', async () => {
    const path = `${B}/plugins/uploads/${SHARED.id}/trial`;
    let submitted = false;
    let done = false;
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: () =>
        jsonResponse({
          ...NO_UPLOADS,
          plugins: [
            {
              ...SHARED,
              mode: 'on',
              trial_passed: done,
              update:
                submitted && !done ? { version: SHARED.version, status: 'checking', retrial: true } : null,
            },
          ],
        }),
      [`POST ${path}`]: () => {
        submitted = true;
        return jsonResponse({}, 202);
      },
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    expect(row).toHaveTextContent('待检查');
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '重新试装' }));
    const dialog = await screen.findByRole('dialog');
    expect(calls.find('POST', path)).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: '重新试装' }));
    expect(await screen.findByText('检查中')).toBeInTheDocument();
    expect(calls.find('POST', path)).toHaveLength(1);
    done = true;
    await waitFor(() => expect(within(row).getAllByText('可用')).toHaveLength(2), { timeout: 5000 });
    await userEvent.click(
      within(screen.getByText('expense-check').closest('tr')!).getByRole('button', { name: /^管理「/ }),
    );
    await screen.findByRole('menuitem', { name: '改分类' });
    expect(screen.queryByRole('menuitem', { name: '重新试装' })).not.toBeInTheDocument();
  });

  it('仅本机的旧包明确确认后才请求增加云端范围', async () => {
    const path = `${B}/plugins/uploads/${SHARED.id}/trial`;
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({
        ...NO_UPLOADS,
        plugins: [{ ...SHARED, mode: 'on', targets: ['device'], trial_passed: false }],
      }),
      [`POST ${path}`]: jsonResponse({}, 202),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    expect(row).toHaveTextContent('仅本机运行');
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '试装并启用云端' }));
    const dialog = await screen.findByRole('dialog');
    expect(calls.find('POST', path)).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: '试装并启用云端' }));
    expect(calls.find('POST', path)[0]?.query.get('enable_cloud')).toBe('true');
  });

  it('未开启试装时解释网页端不可用且不提供重新试装入口', async () => {
    routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({
        ...NO_UPLOADS,
        cloud_available: false,
        plugins: [{ ...SHARED, mode: 'on', trial_passed: false }],
      }),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    expect(row).toHaveTextContent('检查已关闭');
    await userEvent.click(within(row).getByRole('button', { name: /^管理「/ }));
    await screen.findByRole('menuitem', { name: '改分类' });
    expect(screen.queryByRole('menuitem', { name: '重新试装' })).not.toBeInTheDocument();
  });
});
