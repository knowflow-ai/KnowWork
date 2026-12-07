import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomHex } from './randomId';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('randomHex', () => {
  it('是 32 位十六进制，每次不同', () => {
    const ids = new Set(Array.from({ length: 100 }, () => randomHex()));
    expect(ids.size).toBe(100);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('纯 HTTP 页面（没有 crypto.randomUUID）也能用', () => {
    // 非安全上下文里 crypto.randomUUID 不存在，getRandomValues 仍然有（先绑定真的那个再替换）
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    expect(randomHex()).toMatch(/^[0-9a-f]{32}$/);
  });
});
