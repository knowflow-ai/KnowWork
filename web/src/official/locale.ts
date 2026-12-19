/**
 * 官方组件的文案函数 t(key, params)：先查这个包自己的中文词典，再回落到官方公共词典（dsh-client-locale 的 zh，
 * 官方 t() 也是这样回落的：提交、复制这些通用键只在公共词典里）。占位符写法同官方 {name}。
 */
import { zh as common } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts';

export type Translate = (key: string, params?: Readonly<Record<string, unknown>>) => string;

export function translator(
  dict: Readonly<Record<string, string>>,
  overrides: Readonly<Record<string, string>> = {},
): Translate {
  const base = common as Readonly<Record<string, string>>;
  return (key, params) =>
    (overrides[key] ?? dict[key] ?? base[key] ?? key).replace(/\{(\w+)\}/g, (whole, name: string) =>
      params?.[name] === undefined ? whole : String(params[name]),
    );
}
