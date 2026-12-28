import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { jsonResponse, ME, renderWithApp, routeFetch } from '../../../test/render';
import SystemPage from './SystemPage';

afterEach(() => vi.unstubAllGlobals());

function api(allowed = true, extra: Parameters<typeof routeFetch>[0] = {}) {
  return routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    'GET /api/system/check': jsonResponse({ allowed }),
    'GET /api/brand': jsonResponse({ name: 'KnowWork', logo_url: null }),
    'GET /api/system/info': jsonResponse({ knowwork: '0.1.0', dsh: '0.2.1-rc.2', database: null }),
    ...extra,
  });
}

describe('系统设置', () => {
  it('系统信息：授权与各扩展模块的状态', async () => {
    api(true, {
      'GET /api/system/info': jsonResponse({
        knowwork: '0.1.0',
        dsh: null,
        database: '0018',
        license: '授权有效',
        extensions: [
          { name: 'library', enabled: true, reason: null },
          { name: 'demo', enabled: false, reason: '授权里没有「demo」模块' },
        ],
      }),
    });
    renderWithApp(<SystemPage />);
    const info = await screen.findByRole('region', { name: '系统信息' });
    expect(await within(info).findByText('授权有效')).toBeInTheDocument();
    expect(within(info).getByText('已启用')).toBeInTheDocument();
    expect(within(info).getByText('未启用：授权里没有「demo」模块')).toBeInTheDocument();
  });

  it('系统信息：版本号，取不到的写未知', async () => {
    api();
    renderWithApp(<SystemPage />);
    const info = await screen.findByRole('region', { name: '系统信息' });
    expect(screen.getByRole('link', { name: '插件' })).toHaveAttribute('href', '/admin/plugins');
    expect(await within(info).findByText('0.1.0')).toBeInTheDocument();
    expect(within(info).getByText('0.2.1-rc.2')).toBeInTheDocument();
    expect(within(info).getByText('未知')).toBeInTheDocument();
  });

  it('不是系统管理员时看到没有权限，不去取系统信息', async () => {
    const calls = api(false);
    renderWithApp(<SystemPage />);
    expect(await screen.findByText('没有权限')).toBeInTheDocument();
    expect(calls.find('GET', '/api/system/info')).toHaveLength(0);
  });
});
