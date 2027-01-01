import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '../../../test/user';
import { jsonResponse, renderWithApp, routeFetch } from '../../../test/render';
import { validateBrandName, validateLogo } from '../../../api/system';
import { PluginSettings } from './PluginSettings';
import { SpacePlugins } from './SpacePlugins';

afterEach(() => vi.unstubAllGlobals());

const LOGO = '/api/brand/logo?v=1700000000000';
const PATH = '/api/system/brand';
const EMPTY = {
  enabled: true,
  name: '',
  logo_url: null,
  theme: 'default',
  persona: '',
  default_persona: '你是「KnowWork」，企业智能助手',
};
const FILLED = { ...EMPTY, name: '星河智能', theme: 'green', persona: '你是小星', logo_url: LOGO };

function api(current: Record<string, unknown> = EMPTY) {
  const calls = routeFetch({
    'GET /api/brand': jsonResponse({ name: 'KnowWork', logo_url: null, theme: 'default' }),
    [`GET ${PATH}`]: jsonResponse(current),
    [`PUT ${PATH}`]: (call) => {
      const body = call.body as { name: string | null; theme: string; persona: string | null };
      return jsonResponse({ ...current, ...body, name: body.name ?? '', persona: body.persona ?? '' });
    },
    [`PUT ${PATH}/logo`]: jsonResponse({ ...current, logo_url: LOGO }),
    [`DELETE ${PATH}/logo`]: jsonResponse({ ...current, logo_url: null }),
    [`POST ${PATH}/package`]: jsonResponse(FILLED),
  });
  renderWithApp(<PluginSettings pluginKey="branding" />);
  return calls;
}

describe('插件详情 → 品牌定制的设置', () => {
  it('名称、主题色、智能体介绍一起保存；没改过不能点，清空就是恢复默认', async () => {
    const calls = api();
    const name = await screen.findByLabelText('名称');
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeDisabled();
    const persona = screen.getByLabelText('智能体介绍');
    expect(persona).toHaveAttribute('placeholder', '你是「KnowWork」，企业智能助手');
    await userEvent.type(name, '星河智能');
    await userEvent.click(screen.getByRole('radio', { name: '绿' }));
    await userEvent.type(persona, '你是小星');
    await userEvent.click(save);
    await waitFor(() => expect(save).toBeDisabled());
    await userEvent.clear(name);
    await userEvent.clear(persona);
    await userEvent.click(save);
    await waitFor(() => expect(calls.find('PUT', PATH)).toHaveLength(2));
    expect(calls.find('PUT', PATH).map((call) => call.body)).toEqual([
      { name: '星河智能', theme: 'green', persona: '你是小星' },
      { name: null, theme: 'green', persona: null },
    ]);
  });

  it('上传 Logo 先在前端核对类型与大小，换上后可以恢复默认；没保存的字不丢', async () => {
    const calls = api();
    await userEvent.type(await screen.findByLabelText('名称'), '星河');
    const picker = screen.getByLabelText('选择 Logo 图片');
    fireEvent.change(picker, { target: { files: [new File(['GIF89a'], 'a.gif', { type: 'image/gif' })] } });
    expect(await screen.findByText('Logo 只支持 PNG、JPEG、WebP 或 SVG')).toBeInTheDocument();
    expect(calls.find('PUT', `${PATH}/logo`)).toHaveLength(0);

    fireEvent.change(picker, { target: { files: [new File(['png'], 'logo.png', { type: 'image/png' })] } });
    await waitFor(() => expect(screen.getByRole('img', { name: '当前 Logo' })).toHaveAttribute('src', LOGO));
    expect(screen.getByLabelText('名称')).toHaveValue('星河');
    await userEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '恢复默认' })).not.toBeInTheDocument());
  });

  it('导入品牌包先确认会覆盖，导入后表单换成包里的', async () => {
    const calls = api();
    const picker = await screen.findByLabelText('选择品牌包');
    const file = new File(['zip'], 'brand.zip', { type: 'application/zip' });
    fireEvent.change(picker, { target: { files: [file] } });
    const dialog = await screen.findByRole('dialog');
    expect(calls.find('POST', `${PATH}/package`)).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(screen.getByLabelText('名称')).toHaveValue('星河智能'));
    expect(screen.getByRole('radio', { name: '绿' })).toHaveAttribute('aria-checked', 'true');
  });

  it('停用时说清现在是默认品牌，填过的还在', async () => {
    api({ ...FILLED, enabled: false });
    expect(await screen.findByText(/插件停用着/)).toBeInTheDocument();
    expect(screen.getByLabelText('名称')).toHaveValue('星河智能');
  });

  it('名称与 Logo 的前端校验', () => {
    expect(validateBrandName('  ')).toBeNull();
    expect(validateBrandName('x'.repeat(41))).toMatch(/40/);
    expect(validateBrandName('<b>')).toMatch(/尖括号/);
    const big = new File(['x'], 'big.png', { type: 'image/png' });
    Object.defineProperty(big, 'size', { value: 600 * 1024 });
    expect(validateLogo(big)).toMatch(/512 KB/);
    expect(validateLogo(new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }))).toBeNull();
  });
});

describe('插件列表里的系统级插件', () => {
  it('只有启用、停用和配置，没有上架、使用范围、固定', async () => {
    const path = '/api/workspaces/default/plugins/branding';
    const calls = routeFetch({ [`PUT ${path}`]: jsonResponse({}), [`GET ${PATH}`]: jsonResponse(FILLED) });
    const plugin = {
      key: 'branding',
      name: '品牌定制',
      description: '把平台换成自己的品牌',
      mode: 'on',
      detail: '',
      components: [],
      narrowed: false,
      grants: [],
      targets: [],
      category: '平台',
      pinned: false,
      system: true,
    } as const;
    renderWithApp(<SpacePlugins builtin={[plugin]} plugins={[]} loading={false} cloudAvailable />);
    const row = (await screen.findByText('品牌定制')).closest('tr')!;
    expect(within(row).getByText('已启用')).toBeInTheDocument();
    expect(within(row).queryByText('默认安装')).not.toBeInTheDocument();
    expect(row).toHaveTextContent('系统内置');
    expect(row).toHaveTextContent('所有空间');
    expect(within(row).getAllByText('—')).toHaveLength(2);
    await userEvent.click(within(row).getByRole('button', { name: /更多操作/ }));
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['停用']);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(row).getByRole('button', { name: '配置' }));
    expect(await screen.findByLabelText('智能体介绍')).toHaveValue('你是小星');
    expect(calls.find('PUT', path)).toHaveLength(0);
  });
});
