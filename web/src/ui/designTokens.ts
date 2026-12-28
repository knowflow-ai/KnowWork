/**
 * 把组件库的设计变量算成具体值，给不认 var() 的库用（ECharts 的图、Ant Design 的主题）：放一个看不见的元素，
 * 把变量套在样式属性上读计算后的值。深浅色、主题色换了重取。
 */
import { useEffect, useState } from 'react';

/** 变量名、算不出时的兜底、按哪个样式属性算（不给是颜色） */
export type TokenSpec = readonly [name: string, fallback: string, property?: 'color' | 'fontFamily'];

export function readDesignTokens<K extends string>(
  specs: Readonly<Record<K, TokenSpec>>,
): Readonly<Record<K, string>> {
  const probe = document.createElement('span');
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const out = {} as Record<K, string>;
  for (const [key, [name, fallback, property = 'color']] of Object.entries(specs) as [K, TokenSpec][]) {
    probe.style[property] = '';
    probe.style[property] = `var(${name}, ${fallback})`;
    out[key] = getComputedStyle(probe)[property] || fallback;
  }
  probe.remove();
  return out;
}

/** 页面此刻是不是深色：组件库在根元素上标了 data-theme 就照它，否则照系统 */
export function isDark(): boolean {
  const marked = document.documentElement.dataset['theme'];
  if (marked === 'dark' || marked === 'light') return marked === 'dark';
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

/** read 要是写在组件外面的函数；深浅色、主题色变了重新读 */
export function useDesignTokens<T>(read: () => T): T {
  const [value, setValue] = useState(read);
  useEffect(() => {
    const refresh = () => setValue(read());
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-kw-theme', 'class'],
    });
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    media?.addEventListener?.('change', refresh);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.('change', refresh);
    };
  }, [read]);
  return value;
}
