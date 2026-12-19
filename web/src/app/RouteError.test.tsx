import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { Providers } from './Providers';
import { RouteError } from './RouteError';

function Broken(): never {
  throw new Error('bundle script plugins/client.SkillsPage.js failed to load');
}

describe('页面出错的兜底', () => {
  it('内容区换成中文提示和刷新按钮，外面那层（左栏）照常在', async () => {
    // 路由库会把接住的错误打到控制台，这里静音
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const router = createMemoryRouter(
      [
        {
          path: '/',
          element: (
            <div>
              <nav>左栏</nav>
              <Outlet />
            </div>
          ),
          children: [{ errorElement: <RouteError />, children: [{ path: 'skills', element: <Broken /> }] }],
        },
      ],
      { initialEntries: ['/skills'] },
    );
    render(
      <Providers client={new QueryClient()}>
        <RouterProvider router={router} />
      </Providers>,
    );
    expect(await screen.findByText('页面没能打开')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '刷新页面' })).toBeInTheDocument();
    expect(screen.getByText('左栏')).toBeInTheDocument();
    quiet.mockRestore();
  });
});
