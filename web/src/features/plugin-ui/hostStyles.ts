/**
 * 交给插件界面的主题与样式变量（MCP Apps 规范 2026-01-26 的 hostContext.theme 与 styles.variables）：变量名照规范的标准名
 * （--color-text-primary、--border-radius-md 等），值取我们页面当前的设计令牌（组件库的变量），算成具体值再给
 * （iframe 里没有我们的变量）。插件照规范的名字写样式，在我们这里就和页面一个样，深浅色跟着换。
 */
import { useEffect, useState } from 'react';

export type HostTheme = 'light' | 'dark';

type Property =
  'color' | 'fontFamily' | 'fontSize' | 'lineHeight' | 'fontWeight' | 'borderRadius' | 'boxShadow';

/** 规范的变量名 → 我们的变量、用哪个样式属性去算 */
const VARIABLES: readonly (readonly [string, string, Property])[] = [
  ['--color-background-primary', '--color-surface', 'color'],
  ['--color-background-secondary', '--color-surface-secondary', 'color'],
  ['--color-background-tertiary', '--color-surface-tertiary', 'color'],
  ['--color-background-inverse', '--color-background-primary-solid', 'color'],
  // 浅色的功能底色：比对的增删改、提示条这类（规范有这几个名字，组件库对应的是 *-soft）
  ['--color-background-danger', '--color-background-danger-soft', 'color'],
  ['--color-background-success', '--color-background-success-soft', 'color'],
  ['--color-background-warning', '--color-background-warning-soft', 'color'],
  ['--color-background-info', '--color-background-info-soft', 'color'],
  ['--color-text-primary', '--color-text', 'color'],
  ['--color-text-secondary', '--color-text-secondary', 'color'],
  ['--color-text-tertiary', '--color-text-tertiary', 'color'],
  ['--color-text-inverse', '--color-text-primary-solid', 'color'],
  ['--color-text-danger', '--color-text-danger', 'color'],
  ['--color-text-info', '--color-text-info', 'color'],
  ['--color-text-success', '--color-text-success', 'color'],
  ['--color-text-warning', '--color-text-warning', 'color'],
  ['--color-border-primary', '--color-border', 'color'],
  ['--color-border-secondary', '--color-border-subtle', 'color'],
  ['--font-sans', '--font-sans', 'fontFamily'],
  ['--font-mono', '--font-mono', 'fontFamily'],
  ['--font-weight-normal', '--font-weight-normal', 'fontWeight'],
  ['--font-weight-medium', '--font-weight-medium', 'fontWeight'],
  ['--font-weight-semibold', '--font-weight-semibold', 'fontWeight'],
  ['--font-weight-bold', '--font-weight-bold', 'fontWeight'],
  ...(['xs', 'sm', 'md', 'lg'] as const).flatMap((size) => [
    [`--font-text-${size}-size`, `--font-text-${size}-size`, 'fontSize'] as const,
    [`--font-text-${size}-line-height`, `--font-text-${size}-line-height`, 'lineHeight'] as const,
  ]),
  ...(['xs', 'sm', 'md', 'lg', 'xl', 'full'] as const).map(
    (size) => [`--border-radius-${size}`, `--radius-${size}`, 'borderRadius'] as const,
  ),
  ...(['hairline', 'sm', 'md', 'lg'] as const).map(
    (size) => [`--shadow-${size}`, `--shadow-${size}`, 'boxShadow'] as const,
  ),
];

/** 页面此刻的深浅色：组件库在根元素上标了 data-theme 就照它，否则照系统 */
export function currentTheme(): HostTheme {
  const marked = document.documentElement.dataset['theme'];
  if (marked === 'dark' || marked === 'light') return marked;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** 把设计变量算成具体值：放一个看不见的元素，把变量套在对应的样式属性上读计算后的值；算不出的不给 */
export function readHostStyles(): Readonly<Record<string, string>> {
  const probe = document.createElement('span');
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const out: Record<string, string> = {};
  for (const [spec, ours, property] of VARIABLES) {
    probe.style[property] = '';
    probe.style[property] = `var(${ours})`;
    const value = getComputedStyle(probe)[property];
    if (value) out[spec] = value;
  }
  probe.remove();
  return out;
}

export interface HostLook {
  readonly theme: HostTheme;
  readonly variables: Readonly<Record<string, string>>;
}

/** 主题与样式变量；深浅色变了重算（同 ui/chartTokens.ts） */
export function useHostLook(): HostLook {
  const [look, setLook] = useState<HostLook>(() => ({ theme: currentTheme(), variables: readHostStyles() }));
  useEffect(() => {
    const refresh = () => setLook({ theme: currentTheme(), variables: readHostStyles() });
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    media?.addEventListener?.('change', refresh);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.('change', refresh);
    };
  }, []);
  return look;
}
