import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { jsonResponse, renderWithApp, routeFetch } from '../../test/render';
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
