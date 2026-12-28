import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { jsonResponse, renderWithApp, routeFetch } from '../../test/render';
import { BrandMark } from './BrandMark';
import { useBrandHead } from './queries';
import { applyStoredTheme } from './theme';

function Head() {
  useBrandHead();
  return null;
}

const root = () => document.documentElement;

beforeEach(() => {
  delete root().dataset.kwTheme;
  window.localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe('主题色', () => {
  it('页面打开时先套上次用的；不认识的、默认的都不标', () => {
    window.localStorage.setItem('kw.theme', 'orange');
    applyStoredTheme();
    expect(root().dataset.kwTheme).toBe('orange');
    for (const stored of ['default', 'pink']) {
      window.localStorage.setItem('kw.theme', stored);
      applyStoredTheme();
      expect(root().dataset.kwTheme).toBeUndefined();
    }
  });

  it('取到品牌才按它套，取到之前不先退回黑白；套上的记下来，下次打开先用', async () => {
    window.localStorage.setItem('kw.theme', 'green');
    applyStoredTheme();
    let answer: (response: Response) => void = () => undefined;
    routeFetch({ 'GET /api/brand': () => new Promise<Response>((resolve) => (answer = resolve)) });
    renderWithApp(<Head />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(root().dataset.kwTheme).toBe('green');
    answer(jsonResponse({ name: 'KnowWork', logo_url: null, theme: 'blue' }));
    await waitFor(() => expect(root().dataset.kwTheme).toBe('blue'));
    expect(window.localStorage.getItem('kw.theme')).toBe('blue');
  });

  it('品牌换回默认黑白时去掉标记', async () => {
    root().dataset.kwTheme = 'blue';
    routeFetch({ 'GET /api/brand': jsonResponse({ name: 'KnowWork', logo_url: null, theme: 'default' }) });
    renderWithApp(<Head />);
    await waitFor(() => expect(root().dataset.kwTheme).toBeUndefined());
  });
});

describe('取到品牌之前', () => {
  const pending = () => {
    let answer: (response: Response) => void = () => undefined;
    routeFetch({ 'GET /api/brand': () => new Promise<Response>((resolve) => (answer = resolve)) });
    renderWithApp(
      <>
        <Head />
        <BrandMark />
      </>,
    );
    return (body: unknown) => answer(jsonResponse(body));
  };

  it('第一次打开先不显示标识、不改标题，免得闪一下默认品牌', async () => {
    document.title = '加载中…';
    const answer = pending();
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.queryByRole('img', { name: 'KnowWork' })).not.toBeInTheDocument();
    expect(document.title).toBe('加载中…');
    answer({ name: '星河智能', logo_url: null, theme: 'default' });
    expect(await screen.findByText('星河智能')).toBeInTheDocument();
    expect(document.title).toBe('星河智能');
  });

  it('再打开先用上次的，取到新的就换', async () => {
    window.localStorage.setItem(
      'kw.brand',
      JSON.stringify({ name: '星河智能', logo_url: null, theme: 'blue' }),
    );
    const answer = pending();
    expect(screen.getByText('星河智能')).toBeInTheDocument();
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    answer({ name: '新星河', logo_url: null, theme: 'default' });
    expect(await screen.findByText('新星河')).toBeInTheDocument();
    expect(window.localStorage.getItem('kw.brand')).toContain('新星河');
  });
});
