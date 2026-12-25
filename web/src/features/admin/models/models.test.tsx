import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent, { pickOption } from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import ModelsPage from './ModelsPage';
import { providerInput } from './providerForm';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/system';
const ok = () => new Response(null, { status: 204 });
const PROVIDER = {
  id: 'p1',
  name: 'DeepSeek',
  kind: 'openai_compatible',
  base_url: 'https://api.deepseek.com/v1',
  api_key_configured: true,
  api_key_last4: 'abcd',
  enabled: true,
};
const MODEL = {
  id: 'm1',
  provider_id: 'p1',
  alias: 'chat-default',
  name: 'deepseek-chat',
  capabilities: ['chat'],
  context_length: 64000,
  input_price_per_mtok: 2,
  output_price_per_mtok: null,
  currency: 'CNY',
  enabled: true,
};

function api(extra = {}) {
  return routeFetch({
    [`GET ${B}/model-providers`]: jsonResponse([PROVIDER]),
    [`GET ${B}/models`]: jsonResponse([MODEL]),
    [`POST ${B}/model-providers`]: jsonResponse({}, 201),
    [`PATCH ${B}/model-providers/*`]: jsonResponse({}),
    [`DELETE ${B}/model-providers/*`]: ok(),
    [`POST ${B}/models`]: jsonResponse({}, 201),
    [`PATCH ${B}/models/*`]: jsonResponse({}),
    [`DELETE ${B}/models/*`]: ok(),
    [`POST ${B}/models/*/test`]: jsonResponse({ ok: true, latency_ms: 85, message: '' }),
    [`GET ${B}/check`]: jsonResponse({ allowed: true }),
    [`GET ${B}/model-defaults`]: jsonResponse({
      chat: null,
      background: null,
      in_use: { chat: 'm1', background: 'm1' },
    }),
    ...extra,
  });
}

const fill = (dialog: HTMLElement, label: string, value: string) =>
  fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });

describe('模型', () => {
  it('全平台共用：不是系统管理员时不显示配置，也不去取', async () => {
    const calls = api({ [`GET ${B}/check`]: jsonResponse({ allowed: false }) });
    renderWithApp(<ModelsPage />);
    expect(await screen.findByText('没有权限')).toBeInTheDocument();
    expect(calls.find('GET', `${B}/models`)).toHaveLength(0);
  });

  it('模型不按人授权：只有模型、厂商、文档解析三个标签页，没有分组', async () => {
    api();
    renderWithApp(<ModelsPage />);
    await screen.findByText('chat-default');
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['模型', '厂商', '文档解析']);
  });

  it('默认模型：工具栏里选对话默认、后台任务，只列对话模型，选了马上保存；表里标出实际在用的', async () => {
    const SMALL = { ...MODEL, id: 'm2', alias: 'small', name: 'qwen-small' };
    const OFF = { ...MODEL, id: 'm4', alias: 'old', name: 'qwen-old', enabled: false };
    const VECTOR = { ...MODEL, id: 'm3', alias: 'bge', name: 'bge-m3', capabilities: ['embedding'] };
    const calls = api({
      [`GET ${B}/models`]: jsonResponse([MODEL, SMALL, OFF, VECTOR]),
      [`GET ${B}/model-defaults`]: jsonResponse({
        chat: null,
        background: 'm2',
        in_use: { chat: 'm1', background: 'm2' },
      }),
      [`PUT ${B}/model-defaults`]: jsonResponse({
        chat: 'm1',
        background: 'm2',
        in_use: { chat: 'm1', background: 'm2' },
      }),
    });
    const rowOf = (name: string) =>
      screen.getAllByRole('row').find((row) => within(row).queryByText(name)) as HTMLElement;
    renderWithApp(<ModelsPage />);
    const section = await screen.findByRole('region', { name: '默认模型' });
    await waitFor(() =>
      expect(within(section).getByRole('group', { name: '后台任务模型' })).toHaveTextContent('small'),
    );
    expect(within(section).getByRole('group', { name: '对话默认模型' })).toHaveTextContent(
      '自动 · chat-default',
    );
    expect(within(rowOf('deepseek-chat')).getByText('对话默认')).toBeInTheDocument();
    expect(within(rowOf('qwen-small')).getByText('后台任务')).toBeInTheDocument();

    await userEvent.click(
      within(within(section).getByRole('group', { name: '对话默认模型' })).getByRole('button'),
    );
    expect(screen.queryByRole('option', { name: /bge/ })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: /old.*已停用/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('option', { name: 'chat-default' }));
    await waitFor(() => expect(calls.find('PUT', `${B}/model-defaults`)).toHaveLength(1));
    expect(calls.find('PUT', `${B}/model-defaults`)[0]?.body).toEqual({ chat: 'm1' });
    await waitFor(() =>
      expect(within(section).getByRole('group', { name: '对话默认模型' })).toHaveTextContent(
        /^chat-default$/,
      ),
    );
  });

  it('默认模型选的停用了：下拉里写「已停用」，表里标出实际退回去的那个', async () => {
    const OFF = { ...MODEL, id: 'm4', alias: 'old', name: 'qwen-old', enabled: false };
    api({
      [`GET ${B}/models`]: jsonResponse([MODEL, OFF]),
      [`GET ${B}/model-defaults`]: jsonResponse({
        chat: 'm4',
        background: 'm4',
        in_use: { chat: 'm1', background: 'm1' },
      }),
    });
    renderWithApp(<ModelsPage />);
    const section = await screen.findByRole('region', { name: '默认模型' });
    await waitFor(() =>
      expect(within(section).getByRole('group', { name: '对话默认模型' })).toHaveTextContent('old（已停用）'),
    );
    const row = screen.getAllByRole('row').find((r) => within(r).queryByText('deepseek-chat')) as HTMLElement;
    expect(within(row).getByText('对话默认')).toBeInTheDocument();
    expect(within(row).queryByText('后台任务')).not.toBeInTheDocument(); // 跟对话默认是同一个，不重复挂
  });

  it('列出模型、厂商名与单价，连通测试给出结果', async () => {
    const calls = api();
    renderWithApp(<ModelsPage />);
    const row = (await screen.findByText('chat-default')).closest('tr') as HTMLElement;
    expect(within(row).getByText('deepseek-chat')).toBeInTheDocument();
    expect(await within(row).findByText('DeepSeek')).toBeInTheDocument();
    expect(within(row).getByText('2 CNY / —')).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: '测试' }));
    expect(await screen.findByText('「chat-default」连接正常，耗时 85 毫秒')).toBeInTheDocument();
    expect(calls.find('POST', `${B}/models/m1/test`)).toHaveLength(1);
  });

  it('测试不通时说明原因', async () => {
    api({
      [`POST ${B}/models/*/test`]: jsonResponse({ ok: false, latency_ms: null, message: '上游返回 401' }),
    });
    renderWithApp(<ModelsPage />);
    const row = (await screen.findByText('chat-default')).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: '测试' }));
    expect(await screen.findByText('「chat-default」不通：上游返回 401')).toBeInTheDocument();
  });

  const LISTED = {
    [`GET ${B}/model-providers/*/models`]: jsonResponse({
      ok: true,
      message: '',
      models: [
        { name: 'org/big model', context_length: 131072, max_output_tokens: 8192 },
        { name: 'small', context_length: null, max_output_tokens: null },
      ],
    }),
  };

  it('厂商给得出模型列表：从列表里选，别名和长度跟着填；列表里没有的可以手填', async () => {
    const calls = api(LISTED);
    renderWithApp(<ModelsPage />);
    await screen.findByText('chat-default');
    await waitFor(() => expect(screen.getByRole('button', { name: /添加模型/ })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: /添加模型/ }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('从厂商读到 2 个模型')).toBeInTheDocument();
    await pickOption(dialog, '上游模型名', 'org/big model');
    expect(within(dialog).getByLabelText('别名')).toHaveValue('big-model');
    expect(within(dialog).getByLabelText('最大输出（token）')).toHaveValue(8192);
    // 换一个：自动填的跟着换，对方没给长度的清掉
    await pickOption(dialog, '上游模型名', 'small');
    expect(within(dialog).getByLabelText('别名')).toHaveValue('small');
    expect(within(dialog).getByLabelText('最大输出（token）')).toHaveValue(null);
    await userEvent.click(
      within(within(dialog).getByRole('group', { name: '上游模型名' })).getByRole('button'),
    );
    await userEvent.click(await screen.findByText('手动填写'));
    fill(dialog, '上游模型名', 'unlisted');
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/models`)[0]?.body).toMatchObject({ alias: 'small', name: 'unlisted' }),
    );
  });

  it('修改模型：名字不在列表里也照样显示，换了模型不动别名', async () => {
    api(LISTED);
    renderWithApp(<ModelsPage />);
    const row = (await screen.findByText('chat-default')).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: '修改' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('从厂商读到 2 个模型');
    expect(
      within(within(dialog).getByRole('group', { name: '上游模型名' })).getByText('deepseek-chat'),
    ).toBeInTheDocument();
    await pickOption(dialog, '上游模型名', 'small');
    expect(within(dialog).getByLabelText('别名')).toHaveValue('chat-default');
  });

  it('没读到模型列表：说明原因，照样手填', async () => {
    api({
      [`GET ${B}/model-providers/*/models`]: jsonResponse({
        ok: false,
        message: '这个服务没有提供模型列表',
        models: [],
      }),
    });
    renderWithApp(<ModelsPage />);
    await screen.findByText('chat-default');
    await waitFor(() => expect(screen.getByRole('button', { name: /添加模型/ })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: /添加模型/ }));
    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByText('没读到模型列表（这个服务没有提供模型列表），请手动填写'),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText('上游模型名')).toBeInTheDocument();
  });

  it('添加与修改模型、删除需确认', async () => {
    const calls = api();
    renderWithApp(<ModelsPage />);
    await screen.findByText('chat-default');
    await waitFor(() => expect(screen.getByRole('button', { name: /添加模型/ })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: /添加模型/ }));
    const dialog = await screen.findByRole('dialog');
    fill(dialog, '别名', 'bad alias');
    fill(dialog, '上游模型名', 'deepseek-reasoner');
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await screen.findByText('只能用字母、数字与 _ . : -，最长 64 个字符')).toBeInTheDocument();
    fill(dialog, '别名', 'reasoner');
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/models`)[0]?.body).toMatchObject({
        provider_id: 'p1',
        alias: 'reasoner',
        name: 'deepseek-reasoner',
        capabilities: ['chat'],
        thinking: null,
        show_thinking: true,
      }),
    );

    const row = screen.getByText('chat-default').closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: '修改' }));
    const edit = await screen.findByRole('dialog');
    fill(edit, '上游模型名', 'deepseek-chat-v3');
    await pickOption(edit, '思考', '关闭');
    await userEvent.click(within(edit).getByRole('switch', { name: '显示' }));
    fill(edit, '最大输出（token）', '8192');
    await userEvent.click(within(edit).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('PATCH', `${B}/models/m1`)[0]?.body).toMatchObject({
        name: 'deepseek-chat-v3',
        input_price_per_mtok: 2,
        thinking: 'off',
        show_thinking: false,
        max_output_tokens: 8192,
      }),
    );

    await userEvent.click(within(row).getByRole('button', { name: '删除' }));
    const pop = await screen.findByRole('alertdialog', { name: /删除模型「chat-default」/ });
    await userEvent.click(within(pop).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(calls.find('DELETE', `${B}/models/m1`)).toHaveLength(1));
  });
});

describe('厂商', () => {
  it('显示密钥末四位；添加时校验地址；修改留空不改密钥', async () => {
    const calls = api();
    renderWithApp(<ModelsPage />);
    await userEvent.click(await screen.findByRole('tab', { name: '厂商' }));
    const row = (await screen.findByText('https://api.deepseek.com/v1')).closest('tr') as HTMLElement;
    expect(within(row).getByText('已配置 ··abcd')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /添加厂商/ }));
    const dialog = await screen.findByRole('dialog');
    fill(dialog, '名称', '通义');
    fill(dialog, 'API 地址', 'dashscope.aliyuncs.com');
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/地址须为 http/)).toBeInTheDocument();
    fill(dialog, 'API 地址', 'https://dashscope.aliyuncs.com/compatible-mode/v1');
    fill(dialog, 'API Key', 'sk-test');
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('POST', `${B}/model-providers`)[0]?.body).toEqual({
        name: '通义',
        base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        api_key: 'sk-test',
        enabled: true,
      }),
    );

    await userEvent.click(within(row).getByRole('button', { name: '修改' }));
    const edit = await screen.findByRole('dialog');
    expect(within(edit).getByText('已配置（末四位 abcd），留空表示不修改')).toBeInTheDocument();
    await userEvent.click(within(edit).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find('PATCH', `${B}/model-providers/p1`)[0]?.body).not.toHaveProperty('api_key'),
    );

    await userEvent.click(within(row).getByRole('button', { name: '删除' }));
    const pop = await screen.findByRole('alertdialog', { name: /删除厂商「DeepSeek」/ });
    await userEvent.click(within(pop).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(calls.find('DELETE', `${B}/model-providers/p1`)).toHaveLength(1));
  });

  it('providerInput：新密钥、清除与不改三种情况', () => {
    const values = { name: 'x', baseUrl: 'https://a', enabled: true };
    expect(providerInput({ ...values, apiKey: ' k ' }, true, false).apiKey).toBe('k');
    expect(providerInput(values, true, true).apiKey).toBe('');
    expect(providerInput(values, true, false).apiKey).toBeUndefined();
    expect(providerInput(values, false, false).apiKey).toBe('');
  });
});
