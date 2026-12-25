import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import { MyPlugins } from '../../plugins/MyPlugins';
import PluginsPage from './PluginsPage';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/workspaces/default';
const GOAL = {
  key: 'goal',
  name: '长任务目标',
  description: '把一件要做很久的事记成目标',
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
const SETTINGS = { allow_personal: true, allow_personal_device: true, blocked: [] };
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
/** 管理页另外会拉的：成员名单（成员安装的那一页显示谁装的）、「给谁用」的选项 */
const ADMIN_EXTRA = {
  [`GET ${B}/members`]: jsonResponse({ members: [] }),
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
    await userEvent.click(within(row).getByRole('button', { name: '详情' }));
    const sheet = await screen.findByRole('dialog', { name: '长任务目标' });
    expect(within(sheet).getByText('适合要做很久的事。')).toBeInTheDocument();
    expect(within(sheet).getByText('示意图')).toBeInTheDocument();
    expect(within(sheet).queryByRole('img')).not.toBeInTheDocument();
    expect(within(sheet).getByText('目标管理工具')).toBeInTheDocument();
    expect(within(sheet).getByText('@deepseek-ai/dsh-tool-goal')).toBeInTheDocument();
    expect(within(sheet).getByText('全员启用')).toBeInTheDocument();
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
        can_install_device: true,
        cloud_available: true,
      }),
      [`GET ${B}/me/plugins/uploads/*/detail`]: jsonResponse({ detail: '# 用法\n\n写一句话就行' }),
    });
    renderWithApp(<MyPlugins />, { route: '/plugins?tab=mine' });
    // 插件页一个插件一张卡片，点名字打开详情
    const row = await screen.findByRole('article', { name: '周报智能体' });
    expect(within(row).getByText(/把零散记录整理成周报/)).toBeInTheDocument();
    expect(calls.find('GET', `${B}/me/plugins/uploads/${PERSONAL.id}/detail`)).toHaveLength(0);
    await userEvent.click(within(row).getByRole('button', { name: '周报智能体' }));
    const sheet = await screen.findByRole('dialog', { name: '周报智能体' });
    expect(within(sheet).getByText('my-weekly 0.1.0')).toBeInTheDocument();
    expect(await within(sheet).findByRole('heading', { name: '用法' })).toBeInTheDocument();
    expect(within(sheet).getByText('个人插件（你自己装的，只有你能用）')).toBeInTheDocument();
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
    expect(within(row).getByText('预置')).toBeInTheDocument();
    expect(within(screen.getByText('expense-check').closest('tr')!).getByText('npm')).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '删除' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '配置' })).not.toBeInTheDocument();
    const search = screen.getByText('联网搜索').closest('tr')!;
    expect(within(search).getByRole('button', { name: '配置' })).toBeInTheDocument();
    // 可选的写明成员（包括管理员自己）去哪儿打开
    expect(within(search).getByRole('link', { name: '插件页' })).toHaveAttribute('href', '/plugins');
    await userEvent.click(within(row).getByRole('button', { name: /关闭/ }));
    await userEvent.click(await screen.findByRole('option', { name: '可选' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/goal`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/goal`)[0]?.body).toEqual({ mode: 'optional' });
    expect(await screen.findByText('已保存，新开的对话生效')).toBeInTheDocument();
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

  it('空间插件：上传时带上适用于，列表里看得到用到的能力，能删', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, plugins: [SHARED] }),
      [`POST ${B}/plugins/uploads`]: jsonResponse(SHARED, 201),
      [`DELETE ${B}/plugins/uploads/*`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<PluginsPage />);
    const row = (await screen.findByText('expense-check')).closest('tr')!;
    expect(within(row).getByText('联网')).toBeInTheDocument();
    expect(within(row).getByText('云端与本机对话')).toBeInTheDocument();
    expect(within(row).getByText('全体成员')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '上传插件' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/没有容器隔离/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '上传' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('请先选一个 .tgz 或 .zip 压缩包');
    fireEvent.change(within(dialog).getByLabelText('选择插件压缩包'), { target: { files: [archive()] } });
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /本机对话/ }));
    expect(within(dialog).queryByText(/没有容器隔离/)).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '上传' }));
    await waitFor(() => expect(calls.find('POST', `${B}/plugins/uploads`)).toHaveLength(1));
    expect(calls.find('POST', `${B}/plugins/uploads`)[0]?.query.get('targets')).toBe('cloud');

    await userEvent.click(within(row).getByRole('button', { name: '删除' }));
    await userEvent.click(screen.getAllByRole('button', { name: '删除' }).at(-1)!);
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
    expect(await screen.findByText(/只适用于本机对话：会直接往宿主的磁盘写文件/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '详情' }));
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
    expect(screen.getByText('下载后检查')).toBeInTheDocument();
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
    await userEvent.click(within(row).getByRole('button', { name: '给谁用' }));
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
    await userEvent.click(within(row).getByRole('button', { name: '给谁用' }));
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
    await userEvent.click(within(row).getByRole('button', { name: '给谁用' }));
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

  it('成员安装的：看得到谁装了什么，能关掉个人安装、按包名禁用', async () => {
    const calls = routeFetch({
      ...ADMIN_EXTRA,
      [`GET ${B}/members`]: jsonResponse({ members: [{ user_id: 'u-alice', name: '王芳', role: 'editor' }] }),
      [`GET ${B}/plugins`]: jsonResponse({ plugins: [] }),
      [`GET ${B}/plugins/uploads`]: jsonResponse({ ...NO_UPLOADS, member_plugins: [PERSONAL] }),
      [`PUT ${B}/plugins/settings`]: jsonResponse(SETTINGS),
      [`POST ${B}/plugins/uploads/*/adopt`]: jsonResponse(SHARED, 201),
    });
    renderWithApp(<PluginsPage />);
    await userEvent.click(await screen.findByRole('tab', { name: '成员安装的（1）' }));
    const row = (await screen.findByText('my-weekly')).closest('tr')!;
    expect(within(row).getByText('用到文件接口、执行命令')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('switch', { name: '允许成员安装个人插件' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/settings`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/plugins/settings`)[0]?.body).toEqual({
      allow_personal: false,
      allow_personal_device: true,
      blocked: [],
    });
    // 成员提交上来的：转成空间插件
    await userEvent.click(within(row).getByRole('button', { name: '转成空间插件' }));
    await userEvent.click(screen.getAllByRole('button', { name: '转成空间插件' }).at(-1)!);
    await waitFor(() =>
      expect(calls.find('POST', `${B}/plugins/uploads/${PERSONAL.id}/adopt`)).toHaveLength(1),
    );
    await userEvent.click(within(row).getByRole('button', { name: '禁用' }));
    await userEvent.click(screen.getAllByRole('button', { name: '禁用' }).at(-1)!);
    await waitFor(() => expect(calls.find('PUT', `${B}/plugins/settings`)).toHaveLength(2));
    expect(calls.find('PUT', `${B}/plugins/settings`)[1]?.body).toMatchObject({ blocked: ['my-weekly'] });
  });
  it('成员提交上来的：页签标出待处理的个数，排在最前；转之前说清转完默认启用、全体成员都能用', async () => {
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
    await userEvent.click(await screen.findByRole('tab', { name: '成员安装的（1 个待处理）' }));
    await screen.findByText('部门报销台账');
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('部门报销台账');
    expect(rows[0]).toHaveTextContent('已提交给你');
    await userEvent.click(within(rows[0]!).getByRole('button', { name: '转成空间插件' }));
    // 确认框写作者写的标题，不写内部包名
    expect(
      await screen.findByText(/把「部门报销台账」转成空间插件？转完默认启用、全体成员都能用/),
    ).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: '转成空间插件' }).at(-1)!);
    await waitFor(() =>
      expect(calls.find('POST', `${B}/plugins/uploads/${submitted.id}/adopt`)).toHaveLength(1),
    );
  });
  it('成员提交上来的也能退回：必须写原因（提交人看得到），退回过的标「已退回」', async () => {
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
    const [first, second] = screen.getAllByRole('row').slice(1);
    expect(second).toHaveTextContent('已退回');
    expect(within(second!).queryByRole('button', { name: '更多' })).not.toBeInTheDocument();
    await userEvent.click(within(first!).getByRole('button', { name: '更多' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '退回' }));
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
  it('管理页：正在试装的、没通过的在名字下面写明，详情里有试装结果和新增的工具；试装中隔一会儿刷新', async () => {
    const passed = {
      ...SHARED,
      id: 'pi_' + 'c'.repeat(32),
      name: 'stamp',
      tools: ['kw_stamp', 'stamp_confirm'],
      ui: [
        {
          id: 'desk',
          title: '盖章台',
          placement: 'panel',
          app: 'ui/desk.jsx',
          connectDomains: ['https://api.example.com'],
          resourceDomains: ['*'],
        },
        // 旧写法（对话卡片、HTML 文件，没有 app）不认，不列
        {
          id: 'card',
          title: '盖章卡片',
          placement: 'conversation',
          file: 'ui/card.html',
          tools: ['kw_stamp'],
        },
      ],
      app_only_tools: ['stamp_confirm'],
      official_client: true,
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
    // 作者没写标题：用界面名（同使用端的 pluginTitle），包名在详情的副标题里
    expect(within(row('盖章台')).queryByText(/试装/)).not.toBeInTheDocument();
    await waitFor(() => expect(calls.find('GET', `${B}/plugins/uploads`).length).toBeGreaterThan(1), {
      timeout: 4000,
    });

    await userEvent.click(within(row('盖章台')).getByRole('button', { name: '详情' }));
    const sheet = await screen.findByRole('dialog', { name: '盖章台' });
    expect(within(sheet).getByText('stamp 1.2.0')).toBeInTheDocument();
    expect(within(sheet).getByText('通过')).toBeInTheDocument();
    expect(within(sheet).getByText('kw_stamp、stamp_confirm')).toBeInTheDocument();
    // 带的界面、只给界面用的操作、官方客户端界面这里不显示
    expect(within(sheet).getByText('盖章台（右侧标签里打开，能全屏）')).toBeInTheDocument();
    expect(within(sheet).getByText('stamp_confirm')).toBeInTheDocument();
    expect(within(sheet).getByText(/包里带了官方客户端的界面，这里不显示/)).toBeInTheDocument();
    // 界面声明的地址：审批时看得到连哪、从哪加载，写了 * 的说「任意地址」
    expect(within(sheet).getByText('https://api.example.com')).toBeInTheDocument();
    expect(within(sheet).getByText('任意地址')).toBeInTheDocument();
    // 部署没开插件界面联网（列表里 ui_network 为假）：写明这些地址不生效
    expect(within(sheet).getByText(/没有开放插件界面联网.*不生效/)).toBeInTheDocument();
  });
});
