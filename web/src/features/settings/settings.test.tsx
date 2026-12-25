import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../test/user';
import { jsonResponse, ME, renderWithApp, routeFetch } from '../../test/render';
import { browser } from '../admin/tools/login';
import SettingsPage from './SettingsPage';
import { expiryFrom } from './expiry';

afterEach(() => vi.unstubAllGlobals());

const KEY = {
  id: 'k1',
  name: '报表脚本',
  prefix: 'ak_abcd1234',
  scopes: ['conversations:use'],
  workspaceId: 'default',
  createdAt: '2026-10-01T00:00:00+00:00',
  expiresAt: null,
  lastUsedAt: '2026-10-18T01:02:00+00:00',
  revoked: false,
};
function api(extra = {}) {
  return routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    'GET /api/auth/devices': jsonResponse([]),
    'GET /api/auth/api-keys': jsonResponse([KEY, { ...KEY, id: 'k2', name: '旧 Key', revoked: true }]),
    'POST /api/auth/api-keys': jsonResponse(
      { ...KEY, id: 'k3', name: '新脚本', key: 'ak_new_secret_value' },
      201,
    ),
    'DELETE /api/auth/api-keys/*': new Response(null, { status: 204 }),
    'GET /api/workspaces/default/usage/me': jsonResponse([
      { key: 'chat-default', calls: 2, input_tokens: 5, output_tokens: 5, total_tokens: 10, cost: 0 },
    ]),
    ...extra,
  });
}

const BOT = {
  id: 'bot-1',
  label: '李雷的助理',
  platform: 'lark',
  app_id: 'cli_1',
  enabled: true,
  user_id: 'u1',
  created_at: Date.parse('2026-12-09T08:00:00Z'),
  state: 'running',
  error: null,
  avatar: null,
};
const SCAN = {
  id: 'p1',
  url: 'https://open.feishu.cn/page/x',
  code: 'ABCD',
  bot_id: null,
  error: null,
  error_code: null,
};
const MINE = '/api/workspaces/default/me/assistant';

describe('SettingsPage', () => {
  it('账号页显示姓名与邮箱', async () => {
    api();
    renderWithApp(<SettingsPage />);
    expect(await screen.findByText('li@corp.cn')).toBeInTheDocument();
  });

  it('修改密码：先在页面上校验，通过了才提交；原密码不对时说明原因、留在对话框里', async () => {
    let first = true;
    const calls = api({
      'GET /api/auth/me': jsonResponse({ ...ME, hasPassword: true }),
      'PUT /api/auth/me/password': () => {
        const wrong = first;
        first = false;
        return wrong ? jsonResponse({ detail: '原密码不正确' }, 422) : new Response(null, { status: 204 });
      },
    });
    renderWithApp(<SettingsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '修改密码' }));
    const dialog = await screen.findByRole('dialog', { name: '修改密码' });
    const fill = (label: string, value: string) =>
      fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
    const save = () => userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    fill('原密码', 'old password');
    fill('新密码', 'new password');
    fill('确认新密码', 'not the same');
    await save();
    expect(await within(dialog).findByText('两次输入的密码不一致')).toBeInTheDocument();
    expect(calls.find('PUT', '/api/auth/me/password')).toHaveLength(0);
    fill('确认新密码', 'new password');
    await save();
    expect(await screen.findByText(/原密码不正确/)).toBeInTheDocument();
    await save();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls.find('PUT', '/api/auth/me/password')[1]?.body).toEqual({
      currentPassword: 'old password',
      newPassword: 'new password',
    });
  });

  it('没设过密码的人（单点登录进来的）没有修改密码', async () => {
    api({ 'GET /api/auth/me': jsonResponse({ ...ME, hasPassword: false }) });
    renderWithApp(<SettingsPage />);
    expect(await screen.findByText('li@corp.cn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '修改密码' })).not.toBeInTheDocument();
  });

  it('API Key：列表、创建后只显示一次明文、吊销需确认', async () => {
    const calls = api();
    renderWithApp(<SettingsPage />);
    await userEvent.click(screen.getByRole('tab', { name: 'API Key' }));
    const row = (await screen.findByText('报表脚本')).closest('tr') as HTMLElement;
    expect(within(row).getByText('ak_abcd1234…')).toBeInTheDocument();
    expect(within(row).getByText('使用对话')).toBeInTheDocument();
    expect(screen.getByText('已吊销')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /创建 API Key/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('名称'), { target: { value: '新脚本' } });
    await userEvent.click(within(dialog).getByRole('button', { name: '创建' }));
    expect(await screen.findByText('ak_new_secret_value')).toBeInTheDocument();
    expect(screen.getByText('请现在复制保存，关闭后无法再次查看')).toBeInTheDocument();
    const body = calls.find('POST', '/api/auth/api-keys')[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: '新脚本', scopes: ['conversations:use'], workspaceId: 'default' });
    expect(typeof body.expiresAt).toBe('string');
    const issued = screen.getByRole('dialog', { name: '已创建「新脚本」' });
    await userEvent.click(within(issued).getByRole('button', { name: '我已保存' }));
    await waitFor(() => expect(screen.queryByText('ak_new_secret_value')).not.toBeInTheDocument());

    await userEvent.click(within(row).getByRole('button', { name: '吊销' }));
    const pop = await screen.findByRole('alertdialog', { name: /吊销「报表脚本」/ });
    await userEvent.click(within(pop).getByRole('button', { name: '吊销' }));
    await waitFor(() => expect(calls.find('DELETE', '/api/auth/api-keys/k1')).toHaveLength(1));
  });

  it('账号页列出已登录的设备，可以让它退出登录', async () => {
    const calls = api({
      'GET /api/auth/devices': jsonResponse([
        {
          id: 'g1',
          clientId: 'kw-desktop',
          clientName: 'KnowWork 桌面端',
          deviceName: 'Alice 的 MacBook',
          createdAt: '2026-11-12T01:00:00+00:00',
          lastUsedAt: '2026-11-12T02:00:00+00:00',
        },
      ]),
      'DELETE /api/auth/devices/*': new Response(null, { status: 204 }),
    });
    renderWithApp(<SettingsPage />);
    expect(await screen.findByRole('heading', { name: '已登录的设备' })).toBeInTheDocument();
    const row = screen.getByRole('row', { name: /Alice 的 MacBook/ });
    expect(within(row).getByText('KnowWork 桌面端')).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: '退出登录' }));
    const pop = await screen.findByRole('alertdialog', { name: /Alice 的 MacBook/ });
    await userEvent.click(within(pop).getByRole('button', { name: '退出登录' }));
    await waitFor(() => expect(calls.find('DELETE', '/api/auth/devices/g1')).toHaveLength(1));
  });

  it('没有在别的设备登录过时，账号页不显示设备一栏', async () => {
    api({ 'GET /api/auth/devices': jsonResponse([]) });
    renderWithApp(<SettingsPage />);
    expect(await screen.findByText('li@corp.cn')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '已登录的设备' })).not.toBeInTheDocument();
  });

  it('个人 Key 方式去掉后不再有知识源 Key 标签', async () => {
    api();
    renderWithApp(<SettingsPage />);
    expect(await screen.findByRole('tab', { name: '我的用量' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '知识源 Key' })).not.toBeInTheDocument();
  });

  it('网址里的 tab 直接打开那个标签页（对话里「管理记忆」这类入口用），切换时跟着改；不认识的打开第一个', async () => {
    api();
    const { unmount } = renderWithApp(<SettingsPage />, { route: '/settings?tab=usage' });
    expect(await screen.findByRole('tab', { name: '我的用量' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('tab', { name: '账号' }));
    expect(screen.getByRole('tab', { name: '账号' })).toHaveAttribute('aria-selected', 'true');
    unmount();
    renderWithApp(<SettingsPage />, { route: '/settings?tab=nope' });
    expect(await screen.findByRole('tab', { name: '账号' })).toHaveAttribute('aria-selected', 'true');
  });

  it('我的用量按模型汇总', async () => {
    const calls = api();
    renderWithApp(<SettingsPage />);
    await userEvent.click(screen.getByRole('tab', { name: '我的用量' }));
    expect(await screen.findByText('chat-default')).toBeInTheDocument();
    expect(calls.find('GET', '/api/workspaces/default/usage/me')[0]?.query.get('group_by')).toBe('model');
  });

  it('连接：列出能用的全部服务与工具；不用连接的可以直接用，要连接的显示说明、发令牌；断开要确认', async () => {
    const C = '/api/workspaces/default/me/mcp-connections';
    const calls = api({
      [`GET ${C}`]: jsonResponse([
        {
          serverId: 'mcp_0',
          title: 'Context7',
          auth: 'shared',
          status: 'ready',
          tools: [
            { name: 'resolve-library-id', description: '按名字找到库' },
            { name: 'query-docs', description: '查这个库的文档' },
          ],
        },
        {
          serverId: 'mcp_1',
          title: 'GitLab',
          auth: 'user_token',
          help: '在偏好设置 → 访问令牌里生成',
          status: 'none',
          tools: [{ name: 'list_merge_requests', description: '列出合并请求' }],
        },
        {
          serverId: 'mcp_2',
          title: 'Jira',
          auth: 'user_token',
          help: '',
          status: 'invalid',
          display: '****9876',
          connectedAt: '2026-10-20T08:00:00+00:00',
        },
      ]),
      [`PUT ${C}/mcp_1`]: jsonResponse({ serverId: 'mcp_1', title: 'GitLab', status: 'connected' }),
      [`DELETE ${C}/mcp_2`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<SettingsPage />, { route: '/settings?tab=connections' });
    const context7 = (await screen.findByText('Context7')).closest('tr') as HTMLElement;
    expect(within(context7).getByText('可以直接用')).toBeInTheDocument();
    expect(within(context7).getByText('resolve-library-id、query-docs（2 个）')).toBeInTheDocument();
    expect(within(context7).queryByRole('button', { name: '连接' })).not.toBeInTheDocument();
    await userEvent.click(within(context7).getByRole('button', { name: '查看' }));
    const tools = await screen.findByRole('dialog', { name: '「Context7」的工具' });
    expect(within(tools).getByText('查这个库的文档')).toBeInTheDocument();
    await userEvent.click(within(tools).getByRole('button', { name: '知道了' }));
    const gitlab = screen.getByText('GitLab').closest('tr') as HTMLElement;
    expect(within(gitlab).getByText('未连接')).toBeInTheDocument();
    const jira = screen.getByText('Jira').closest('tr') as HTMLElement;
    expect(within(jira).getByText('已失效，请重新连接')).toBeInTheDocument();

    await userEvent.click(within(gitlab).getByRole('button', { name: '连接' }));
    const dialog = await screen.findByRole('dialog', { name: '连接「GitLab」' });
    expect(within(dialog).getByText('在偏好设置 → 访问令牌里生成')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('你的令牌'), ' tok-1 ');
    await userEvent.click(within(dialog).getByRole('button', { name: '连接' }));
    await waitFor(() => expect(calls.find('PUT', `${C}/mcp_1`)[0]?.body).toEqual({ token: 'tok-1' }));
    expect(await screen.findByText('已连接，新开一个对话就能用「GitLab」')).toBeInTheDocument();

    await userEvent.click(within(jira).getByRole('button', { name: '断开' }));
    const pop = await screen.findByRole('alertdialog', { name: /断开「Jira」/ });
    await userEvent.click(within(pop).getByRole('button', { name: '断开' }));
    await waitFor(() => expect(calls.find('DELETE', `${C}/mcp_2`)).toHaveLength(1));
  });

  it('连接：OAuth 授权的服务点「连接」跳到对方页面；回来时提示结果并去掉网址上的参数', async () => {
    const go = vi.spyOn(browser, 'go').mockImplementation(() => undefined);
    const C = '/api/workspaces/default/me/mcp-connections';
    const calls = api({
      [`GET ${C}`]: jsonResponse([
        { serverId: 'mcp_1', title: 'GitHub', auth: 'oauth', status: 'connected', connectedAt: null },
        { serverId: 'mcp_2', title: 'Notion', auth: 'oauth', status: 'none' },
      ]),
      [`POST ${C}/mcp_2/login`]: jsonResponse({ authorizeUrl: 'https://notion.example/authorize' }),
    });
    renderWithApp(<SettingsPage />, { route: '/settings?tab=connections&mcpConnected=mcp_1' });
    expect(await screen.findByText('已连接，新开一个对话就能用')).toBeInTheDocument();
    const github = (await screen.findByText('GitHub')).closest('tr') as HTMLElement;
    expect(within(github).getByText('已连接 · OAuth 授权')).toBeInTheDocument();
    const notion = screen.getByText('Notion').closest('tr') as HTMLElement;
    await userEvent.click(within(notion).getByRole('button', { name: '连接' }));
    await waitFor(() => expect(go).toHaveBeenCalledWith('https://notion.example/authorize'));
    expect(calls.find('POST', `${C}/mcp_2/login`)[0]?.body).toEqual({
      returnTo: '/settings?tab=connections',
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    go.mockRestore();
  });

  it('有效期换算', () => {
    const now = new Date('2026-10-19T00:00:00Z');
    expect(expiryFrom(0, now)).toBeNull();
    expect(expiryFrom(30, now)).toBe('2026-11-18T00:00:00.000Z');
  });

  it('个人助理：空间没开放、自己也没接过时没有这个标签', async () => {
    api({ [`GET ${MINE}`]: jsonResponse({ enabled: false, bots: [] }) });
    renderWithApp(<SettingsPage />);
    expect(await screen.findByText('li@corp.cn')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '个人助理' })).not.toBeInTheDocument();
  });

  it('个人助理：扫码接到飞书，建好后自动检查配置；列表能停用、移除', async () => {
    let polled = 0;
    const calls = api({
      [`GET ${MINE}`]: jsonResponse({ enabled: true, bots: [BOT] }),
      [`POST ${MINE}/provisions`]: jsonResponse({ ...SCAN, state: 'waiting' }, 201),
      [`GET ${MINE}/provisions/p1`]: () => {
        polled += 1;
        // 第一次还在等扫码，之后建好了
        return polled === 1
          ? jsonResponse({ ...SCAN, state: 'waiting' })
          : jsonResponse({ ...SCAN, state: 'done', bot_id: 'bot-1' });
      },
      [`DELETE ${MINE}/provisions/p1`]: new Response(null, { status: 204 }),
      [`GET ${MINE}/bots/bot-1/check`]: jsonResponse({
        state: 'incomplete',
        issues: [{ code: 'scopes', message: '发布的版本里缺这些权限', items: ['im:chat:read'], url: null }],
        reason: '',
        retry: false,
      }),
      [`PATCH ${MINE}/bots/bot-1`]: jsonResponse({ ...BOT, enabled: false, state: 'stopped' }),
      [`DELETE ${MINE}/bots/bot-1`]: new Response(null, { status: 204 }),
    });
    renderWithApp(<SettingsPage />);
    await userEvent.click(await screen.findByRole('tab', { name: '个人助理' }));
    const row = (await screen.findByText('李雷的助理')).closest('tr') as HTMLElement;
    expect(within(row).getByText('在线')).toBeInTheDocument();
    expect(within(row).getByText('cli_1')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /接到飞书/ }));
    const dialog = await screen.findByRole('dialog', { name: '接到飞书' });
    await userEvent.click(within(dialog).getByRole('button', { name: '开始扫码' }));
    expect(calls.find('POST', `${MINE}/provisions`)[0]?.body).toEqual({ label: '李雷的助理' });
    expect(await within(dialog).findByText('验证码 ABCD')).toBeInTheDocument();
    expect(
      await within(dialog).findByText('已接好，去飞书里给它发一句话试试', {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(polled).toBeGreaterThan(1);
    expect(await within(dialog).findByText('发布的版本里缺这些权限')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: '开发者后台' })).toHaveAttribute(
      'href',
      'https://open.feishu.cn/app/cli_1/version',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: '完成' }));

    await userEvent.click(within(row).getByRole('button', { name: '停用' }));
    await waitFor(() =>
      expect(calls.find('PATCH', `${MINE}/bots/bot-1`)[0]?.body).toEqual({ enabled: false }),
    );
    await userEvent.click(within(row).getByRole('button', { name: '移除' }));
    const pop = await screen.findByRole('alertdialog', { name: /移除「李雷的助理」/ });
    await userEvent.click(within(pop).getByRole('button', { name: '移除' }));
    await waitFor(() => expect(calls.find('DELETE', `${MINE}/bots/bot-1`)).toHaveLength(1));
  });

  it('个人助理：填已有应用的凭据接入，先给绑定码，在飞书里认领后显示已绑定', async () => {
    const EXISTING = { ...BOT, id: 'bot-9', app_id: 'cli_9', bound: false };
    let stage: 'none' | 'unbound' | 'bound' = 'none';
    const calls = api({
      [`GET ${MINE}`]: () =>
        jsonResponse({
          enabled: true,
          bots: stage === 'none' ? [] : [{ ...EXISTING, bound: stage === 'bound' }],
        }),
      [`POST ${MINE}/bots`]: () => {
        stage = 'unbound';
        return jsonResponse(
          { bot: EXISTING, binding: { code: '012345', expires_at: Date.now() + 600_000 } },
          201,
        );
      },
      [`GET ${MINE}/bots/bot-9/check`]: jsonResponse({
        state: 'ready',
        issues: [],
        reason: '',
        retry: false,
      }),
    });
    renderWithApp(<SettingsPage />);
    await userEvent.click(await screen.findByRole('tab', { name: '个人助理' }));
    await userEvent.click(await screen.findByRole('button', { name: /接到飞书/ }));
    const dialog = await screen.findByRole('dialog', { name: '接到飞书' });
    await userEvent.click(within(dialog).getByRole('radio', { name: '填已有应用的凭据' }));
    await userEvent.type(within(dialog).getByLabelText('App ID'), ' cli_9 ');
    await userEvent.type(within(dialog).getByLabelText('App Secret'), 's3cret');
    await userEvent.click(within(dialog).getByRole('button', { name: '接入' }));
    await waitFor(() =>
      expect(calls.find('POST', `${MINE}/bots`)[0]?.body).toEqual({
        label: '李雷的助理',
        app_id: 'cli_9',
        app_secret: 's3cret',
      }),
    );
    expect(await within(dialog).findByLabelText('绑定码')).toHaveTextContent('012345');
    stage = 'bound';
    expect(await within(dialog).findByText(/已绑定好了/, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(within(dialog).queryByLabelText('绑定码')).not.toBeInTheDocument();
  });

  it('个人助理：待绑定的那一行能重新生成绑定码', async () => {
    const calls = api({
      [`GET ${MINE}`]: jsonResponse({ enabled: true, bots: [{ ...BOT, bound: false }] }),
      [`POST ${MINE}/bots/bot-1/binding`]: jsonResponse(
        { code: '654321', expires_at: Date.now() + 600_000 },
        201,
      ),
      [`GET ${MINE}/bots/bot-1/check`]: jsonResponse({
        state: 'ready',
        issues: [],
        reason: '',
        retry: false,
      }),
    });
    renderWithApp(<SettingsPage />);
    await userEvent.click(await screen.findByRole('tab', { name: '个人助理' }));
    const row = (await screen.findByText('李雷的助理')).closest('tr') as HTMLElement;
    expect(within(row).getByText(/待绑定/)).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: '绑定' }));
    const dialog = await screen.findByRole('dialog', { name: '绑定「李雷的助理」' });
    await userEvent.click(within(dialog).getByRole('button', { name: '生成绑定码' }));
    expect(await within(dialog).findByLabelText('绑定码')).toHaveTextContent('654321');
    expect(calls.find('POST', `${MINE}/bots/bot-1/binding`)).toHaveLength(1);
  });
});
