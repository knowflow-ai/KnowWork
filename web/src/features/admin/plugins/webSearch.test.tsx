import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent, { pickOption } from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import { PluginSettings } from './PluginSettings';

afterEach(() => vi.unstubAllGlobals());

const B = '/api/workspaces/default';
const PATH = `${B}/web-search`;
const EMPTY = {
  provider: null,
  api_key_set: false,
  api_key_last4: null,
  base_url: '',
  count: 10,
  send_question: true,
  fetch_mode: 'local',
  updated_at: null,
  providers: [
    {
      id: 'deepseek',
      label: 'DeepSeek',
      description: 'DeepSeek 开放平台的搜索',
      key_help: '在开放平台申请',
      default_base_url: 'https://search.example.com',
      max_results: 50,
      can_fetch: true,
    },
  ],
  usage_month: '2026-12',
  usage: [],
};
const SAVED = {
  ...EMPTY,
  provider: 'deepseek',
  api_key_set: true,
  api_key_last4: '9876',
  updated_at: '2026-12-21T10:00:00Z',
  usage: [
    { user_id: 'u-1', provider: 'deepseek', searches: 3, fetches: 1 },
    { user_id: 'u-1', provider: 'other', searches: 2, fetches: 0 },
  ],
};

function api(current: Record<string, unknown>) {
  const calls = routeFetch({
    [`GET ${B}/members`]: jsonResponse({ members: [] }),
    [`GET ${PATH}`]: jsonResponse(current),
    [`PUT ${PATH}`]: jsonResponse(SAVED),
    [`POST ${PATH}/test`]: jsonResponse({ ok: false, message: 'API Key 不对', latency_ms: 12 }),
  });
  renderWithApp(<PluginSettings pluginKey="web-search" />);
  return calls;
}

describe('插件详情 → 联网搜索的设置', () => {
  it('没选服务商时只有网页读取；选了要填 Key，测试不保存，保存后只回末四位', async () => {
    const calls = api(EMPTY);
    expect(await screen.findByText('没选时对话里只能读网页，不能搜索')).toBeInTheDocument();
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();

    await pickOption(document.body, '搜索服务商', /DeepSeek/);
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('要填 API Key')).toBeInTheDocument();
    expect(calls.find('PUT', PATH)).toHaveLength(0);

    await userEvent.type(screen.getByLabelText('API Key'), 'test-key');
    await userEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('API Key 不对')).toBeInTheDocument();
    expect(calls.find('POST', `${PATH}/test`)[0]?.body).toEqual({
      provider: 'deepseek',
      base_url: '',
      api_key: 'test-key',
    });

    await pickOption(document.body, '网页读取', /交给 DeepSeek 读取/);
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    expect(calls.find('PUT', PATH)[0]?.body).toEqual({
      provider: 'deepseek',
      api_key: 'test-key',
      base_url: '',
      count: 10,
      send_question: true,
      fetch_mode: 'provider',
    });
    expect(await screen.findByText(/末四位 9876/)).toBeInTheDocument();
  });

  it('Key 留空就不改；换回不搜索时读取退回自己抓；同一个人的次数合在一起', async () => {
    const calls = api({ ...SAVED, fetch_mode: 'provider' });
    expect(await screen.findByText('搜索 5 次，读取 1 次')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(1));
    expect(calls.find('PUT', PATH)[0]?.body).not.toHaveProperty('api_key');

    await pickOption(document.body, '搜索服务商', /不搜索/);
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(2));
    expect(calls.find('PUT', PATH)[1]?.body).toMatchObject({ provider: null, fetch_mode: 'local' });
  });
});
