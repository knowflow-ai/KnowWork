import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent, { pickOption } from '../../../test/user';
import { jsonResponse, ME, renderWithApp, routeFetch } from '../../../test/render';
import { ParserTab } from './ParserTab';

afterEach(() => vi.unstubAllGlobals());

const PATH = '/api/system/document-parser';
const ENV = {
  source: 'env',
  enabled: true,
  base_url: 'http://env-mineru:8000',
  server_url: '',
  api_key_set: false,
  api_key_last4: null,
  lang: 'ch',
  max_concurrency: 3,
  updated_at: null,
};

const SELF = { kind: 'mineru', label: '本地部署', fixed_url: false, notice: '', token_help: '' };
const CLOUD = {
  kind: 'cloud_x',
  label: '某在线解析',
  fixed_url: true,
  notice: '文件会上传到 parse.example.com',
  token_help: '在对方的管理页申请',
};

function api(current: Record<string, unknown> = ENV) {
  return routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    [`GET ${PATH}`]: jsonResponse(current),
    [`PUT ${PATH}`]: (call) =>
      jsonResponse({
        ...current,
        source: 'settings',
        base_url: (call.body as { base_url: string }).base_url,
        api_key_set: true,
        api_key_last4: '1234',
        updated_at: '2026-10-22T10:00:00Z',
      }),
    [`POST ${PATH}/test`]: jsonResponse({ ok: false, message: '服务要求令牌，或令牌不对', latency_ms: 12 }),
  });
}

describe('模型 → 文档解析', () => {
  it('说明现在用的是哪份配置；保存时令牌留空就不改', async () => {
    const calls = api();
    renderWithApp(<ParserTab />);
    expect(
      await screen.findByText(/现在用的是部署时的环境变量（http:\/\/env-mineru:8000）/),
    ).toBeInTheDocument();
    const url = screen.getByLabelText('MinerU 地址');
    await userEvent.clear(url);
    await userEvent.type(url, 'mineru:8000');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/要以 http:\/\/ 或 https:\/\/ 开头/)).toBeInTheDocument();
    expect(calls.find('PUT', PATH)).toHaveLength(0);

    await userEvent.clear(url);
    await userEvent.type(url, 'http://mineru:8000');
    await userEvent.type(screen.getByLabelText('VLM 服务地址'), 'http://127.0.0.1:30000');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    expect(calls.find('PUT', PATH)[0]?.body).toEqual({
      kind: 'mineru',
      enabled: true,
      base_url: 'http://mineru:8000',
      server_url: 'http://127.0.0.1:30000',
      backend: 'auto',
      lang: 'ch',
      max_concurrency: 3,
    });
    expect(await screen.findByText('正在使用这里的配置。')).toBeInTheDocument();
    expect(screen.getByText(/末四位 1234/)).toBeInTheDocument();
  });

  it('可以强制 VLM 模式；VLM、hybrid 模式没填 VLM 服务地址时不让保存', async () => {
    const calls = api();
    renderWithApp(<ParserTab />);
    await screen.findByText(/现在用的是部署时的环境变量/);
    await pickOption(document.body, '解析模式', /^VLM/);
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('VLM、hybrid 模式要填 VLM 服务地址')).toBeInTheDocument();
    expect(calls.find('PUT', PATH)).toHaveLength(0);
    await userEvent.type(screen.getByLabelText('VLM 服务地址'), 'http://127.0.0.1:30000');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    expect(calls.find('PUT', PATH)[0]?.body).toMatchObject({
      backend: 'vlm-http-client',
      server_url: 'http://127.0.0.1:30000',
    });
  });

  it('测试连接把原因显示出来；新令牌一起带上', async () => {
    const calls = api({ ...ENV, source: 'none', base_url: '' });
    renderWithApp(<ParserTab />);
    expect(await screen.findByText(/还没有配置/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('MinerU 地址'), 'http://mineru:8000');
    await userEvent.type(screen.getByLabelText('访问令牌'), 'token-123456');
    await userEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('服务要求令牌，或令牌不对')).toBeInTheDocument();
    expect(calls.find('POST', `${PATH}/test`)[0]?.body).toEqual({
      kind: 'mineru',
      base_url: 'http://mineru:8000',
      api_key: 'token-123456',
    });
  });

  it('只有本地部署这一种时不显示「部署方式」', async () => {
    api();
    renderWithApp(<ParserTab />);
    await screen.findByText(/现在用的是部署时的环境变量/);
    expect(screen.queryByLabelText('部署方式')).not.toBeInTheDocument();
  });

  it('扩展登记的部署方式：地址固定、只填令牌，写明提醒；没有令牌不让保存', async () => {
    const calls = api({ ...ENV, source: 'none', base_url: '', kinds: [SELF, CLOUD] });
    renderWithApp(<ParserTab />);
    await screen.findByText(/还没有配置/);
    await pickOption(document.body, '部署方式', '某在线解析');
    expect(screen.queryByLabelText('MinerU 地址')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('VLM 服务地址')).not.toBeInTheDocument();
    expect(screen.queryByText('解析模式')).not.toBeInTheDocument();
    expect(screen.getByText('文件会上传到 parse.example.com')).toBeInTheDocument();
    expect(screen.getByText(/在对方的管理页申请/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('要填 Token')).toBeInTheDocument();
    expect(calls.find('PUT', PATH)).toHaveLength(0);

    await userEvent.type(screen.getByLabelText('Token'), 'good-token-1234');
    await userEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(calls.find('POST', `${PATH}/test`)).toHaveLength(1));
    expect(calls.find('POST', `${PATH}/test`)[0]?.body).toEqual({
      kind: 'cloud_x',
      base_url: '',
      api_key: 'good-token-1234',
    });
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    expect(calls.find('PUT', PATH)[0]?.body).toEqual({
      kind: 'cloud_x',
      enabled: true,
      base_url: '',
      server_url: '',
      backend: 'auto',
      lang: 'ch',
      max_concurrency: 3,
      api_key: 'good-token-1234',
    });
  });

  it('从在线服务切回本地部署：地址栏不带出在线服务的地址；停用时不要求令牌', async () => {
    const calls = api({
      ...ENV,
      source: 'settings',
      kind: 'cloud_x',
      base_url: 'https://parse.example.com',
      api_key_set: true,
      api_key_last4: '1234',
      kinds: [SELF, CLOUD],
    });
    renderWithApp(<ParserTab />);
    await screen.findByText('正在使用这里的配置。');
    await pickOption(document.body, '部署方式', '本地部署');
    expect(screen.getByLabelText('MinerU 地址')).toHaveValue('');
    expect(screen.getByText('MinerU 前面有网关要求令牌时才填，一般留空')).toBeInTheDocument();

    await pickOption(document.body, '部署方式', '某在线解析');
    await userEvent.click(screen.getByRole('switch', { name: '启用文档解析' }));
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    expect(calls.find('PUT', PATH)[0]?.body).toMatchObject({ kind: 'cloud_x', enabled: false });
  });

  it('存的部署方式用不了（提供它的扩展没启用）时说清楚', async () => {
    api({
      ...ENV,
      source: 'settings',
      kind: 'cloud_x',
      available: false,
      kinds: [SELF],
    });
    renderWithApp(<ParserTab />);
    expect(await screen.findByText(/现在保存的部署方式用不了/)).toBeInTheDocument();
  });
});

it('自动识别 4.5.8，切换为档位选择，保存不带旧版 VLM 地址', async () => {
  const calls = routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    [`GET ${PATH}`]: jsonResponse({ ...ENV, server_url: 'http://old:30000' }),
    [`POST ${PATH}/test`]: jsonResponse({
      ok: true,
      version: '4.5.8',
      message: 'MinerU 4.5.8 可访问',
      tiers: ['flash', 'standard', 'advanced'],
    }),
    [`PUT ${PATH}`]: jsonResponse({ ...ENV, source: 'settings', backend: 'v4-advanced' }),
  });
  renderWithApp(<ParserTab />);
  await userEvent.click(await screen.findByRole('button', { name: '测试连接' }));
  await screen.findByText('MinerU 4.5.8 可访问');
  expect(screen.getByText(/服务端并发请在 MinerU 部署时配置/)).toBeInTheDocument();
  expect(screen.queryByLabelText('VLM 服务地址')).not.toBeInTheDocument();
  expect(screen.queryByText('识别语言')).not.toBeInTheDocument();
  expect(screen.getByText('Advanced')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(calls.find('PUT', PATH)[0]?.body).toMatchObject({ backend: 'v4-advanced', server_url: '' }),
  );
  expect(await screen.findByText('Advanced')).toBeInTheDocument();
  await userEvent.clear(screen.getByLabelText('MinerU 地址'));
  expect(screen.getByLabelText('VLM 服务地址')).toBeInTheDocument();
});
