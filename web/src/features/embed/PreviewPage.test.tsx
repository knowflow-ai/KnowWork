import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { jsonResponse, renderWithApp } from '../../test/render';
import PreviewPage from './PreviewPage';

const KEY = 'ws1~abcdefghijklmnopqrstuvwx';
const CONFIG = {
  title: 'AI 问数',
  greeting: '',
  starters: [],
  color: '#112233',
  position: 'right',
  answerMode: 'agent',
  access: 'public',
};
let config: Response;

beforeEach(() => {
  config = jsonResponse(CONFIG);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === `/api/embed/v1/channels/${encodeURIComponent(KEY)}` ? config : jsonResponse({}),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.querySelectorAll('script[data-knowwork-preview]').forEach((script) => script.remove());
});

const render = () => renderWithApp(<PreviewPage />, { route: `/preview/${KEY}`, path: '/preview/:key' });
const scripts = () => [...document.querySelectorAll<HTMLScriptElement>('script[data-knowwork-preview]')];

describe('网页接入的预览页', () => {
  it('示意网页上挂的就是嵌入代码里那行悬浮窗脚本，只挂一次；说明写渠道名，公开访问能看整页', async () => {
    render();
    expect(await screen.findByText(/「AI 问数」的预览：右下角的按钮就是访客/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '看整页的样子' })).toHaveAttribute(
      'href',
      `/s/${encodeURIComponent(KEY)}`,
    );
    render(); // 再挂一次（开发时 React 会把副作用跑两遍）：页面上还是只有一行脚本
    expect(scripts()).toHaveLength(1);
    const [script] = scripts();
    expect(script?.getAttribute('src')).toBe('/embed/v1/widget.js');
    expect(script?.dataset.channel).toBe(KEY);
    expect(script?.dataset.tokenUrl).toBeUndefined();
  });

  it('认证访问：悬浮窗去 KnowWork 的预览接口取登录信息（登录着的渠道管理员按本人打开），没有整页链接', async () => {
    config = jsonResponse({ ...CONFIG, access: 'member' });
    render();
    expect(await screen.findByText(/渠道管理员点开会按本人打开、能直接问/)).toBeInTheDocument();
    expect(scripts()[0]?.dataset.tokenUrl).toBe(
      `/api/workspaces/ws1/channels/web-preview?key=${encodeURIComponent(KEY)}`,
    );
    expect(screen.queryByRole('link', { name: '看整页的样子' })).toBeNull();
  });

  it('入口关了或不存在：说清楚', async () => {
    config = jsonResponse({ detail: '这个入口已经关闭或不存在' }, 404);
    render();
    expect(await screen.findByText('这个入口已经关闭或不存在')).toBeInTheDocument();
    expect(scripts()).toHaveLength(0);
  });
});
