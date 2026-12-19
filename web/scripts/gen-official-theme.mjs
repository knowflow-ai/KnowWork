#!/usr/bin/env node
/**
 * 官方组件用的样式变量（src/official/theme.css）：官方主题包定义的变量原样带上，颜色套我们的配色
 * （配色规则：中性色用纯灰、强调用单色，同我们界面的单色风格）：
 * - 取官方主题包里 `:root`、浅色 `body`、`body,body *`、深色 `body[data-ds-dark-theme]` 这几段定义的全部变量
 *   （同一个选择器有好几段，全部合并，后面的覆盖前面的；只取一段会漏掉按钮等变量）；
 * - 偏蓝的中性色换成同亮度的纯灰，蓝色强调换成单色，链接用我们的链接色；
 * - 圆角刻度对齐组件库（apps-sdk-ui 的 --radius-*），字体换成我们的字体栈，用户气泡用我们的气泡底色。
 * 变量挂在页面根上：官方的悬浮卡片、提示、菜单渲染到 body 下（portal），只挂在某个容器上时它们取不到。
 * 深色跟着我们的深色开关（根元素 data-theme="dark"）。
 * 升级 DSH（前端的官方包换版本）后重跑：
 *   node scripts/gen-official-theme.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const themePackage = resolve(HERE, '../node_modules/@deepseek-ai/dsh-client-ui-theme');
const source = readFileSync(join(themePackage, 'lib', 'client.js'), 'utf8');
const version = JSON.parse(readFileSync(join(themePackage, 'package.json'), 'utf8')).version;

// 链接色同 styles/tokens.css 的 --kw-link
const LINK = { light: '#2b7de9', dark: '#5ea2f2' };
const MONO = { light: 'var(--dsw-alias-label-primary)', dark: 'var(--dsw-alias-label-primary)' };
const ACCENTS = {
  link: LINK,
  'label-primary-bluish': MONO,
  'trajectory-accent': MONO,
  'label-deep-diving': MONO,
  'label-deep-diving-shimmer': MONO,
  'state-business-primary': MONO,
  'brand-primary-new-colorprimary-new-color': MONO,
  'toast-action': LINK,
  'button-info-fill': { light: 'var(--dsw-alias-label-primary)', dark: '#4a4a4a' },
  'button-info-hover': { light: '#3d3d3d', dark: '#5c5c5c' },
};
const KEEP = new Set(['bg-document-selection', 'chart-messages']);
/** 圆角：官方 4/8/12/16/20/28px，组件库 4/6/8/10/12/16/20/24px，按同一档用途对齐到组件库 */
const RADIUS = { xs: '4px', sm: '6px', md: '8px', lg: '12px', xl: '16px', panel: '24px' };
/** 字体：同 src/styles/index.css 的 --font-sans */
const FONT =
  "ui-sans-serif, -apple-system, system-ui, 'Segoe UI', 'Noto Sans', 'Helvetica', 'Arial', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";

/** 选择器正好是 selectors 之一的所有段里定义的变量，按出现先后合并 */
function block(...selectors) {
  const vars = new Map();
  for (const match of source.matchAll(/([^{}`;"'\n]{1,80})\{([^{}]*--[a-z][^{}]*)\}/g)) {
    if (!selectors.includes(match[1].trim())) continue;
    for (const v of match[2].matchAll(/(--[a-z][a-z0-9-]*)\s*:\s*([^;]+)/g)) vars.set(v[1], v[2].trim());
  }
  if (vars.size === 0) throw new Error(`官方主题里没有 ${selectors.join('、')} 这几段`);
  return vars;
}

const root = block(':root');
const light = block('body', 'body,body *');
const dark = block('body[data-ds-dark-theme]');
const statics = new Map(
  [...source.matchAll(/--dsw-static-((?:neutral-bluish|blue|deepseek)-[0-9]+)\s*:\s*(#[0-9a-fA-F]{3,8})/g)].map((m) => [
    m[1],
    m[2],
  ]),
);
const expand = (hex) => (hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join('')}` : hex);
const channels = (hex) => [1, 3, 5].map((i) => Number.parseInt(expand(hex.toLowerCase()).slice(i, i + 2), 16));
function gray(hex) {
  const full = expand(hex.toLowerCase());
  const [r, g, b] = channels(full);
  const channel = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)
    .toString(16)
    .padStart(2, '0');
  return `#${channel}${channel}${channel}${full.slice(7)}`;
}
const isBluish = (hex) => {
  const [r, g, b] = channels(hex);
  return b > r + 4 && b >= g;
};
function neutralize(value) {
  const ref = value.match(/^var\(--dsw-static-((?:neutral-bluish|blue|deepseek)-[0-9]+)\)$/);
  if (ref) {
    const hex = statics.get(ref[1]);
    if (hex === undefined) throw new Error(`官方色板里没有 ${ref[1]}`);
    return gray(hex);
  }
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(value) && isBluish(value)) return gray(value);
  return undefined;
}

const ours = { light: new Map(), dark: new Map() };
for (const [name, lightValue] of light) {
  if (!name.startsWith('--dsw-alias-') && !name.startsWith('--dsw-specific-')) continue;
  const key = name.replace(/^--dsw-(alias|specific)-/, '');
  if (KEEP.has(key)) continue;
  const darkValue = dark.get(name) ?? lightValue;
  const accent = ACCENTS[key];
  const next = accent ?? { light: neutralize(lightValue), dark: neutralize(darkValue) };
  if (next.light === undefined && next.dark === undefined) continue;
  ours.light.set(name, next.light ?? lightValue);
  ours.dark.set(name, next.dark ?? darkValue);
}
for (const [k, v] of Object.entries(RADIUS)) {
  ours.light.set(`--dsw-radius-${k}`, v);
  ours.dark.set(`--dsw-radius-${k}`, v);
}
ours.light.set('--dsh-font-family-text-default', FONT);
ours.dark.set('--dsh-font-family-text-default', FONT);
// 用户气泡：同我们的 --kw-user-bubble-bg（组件库 --color-surface-tertiary）
ours.light.set('--dsw-specific-bubble', '#f3f3f3');
ours.dark.set('--dsw-specific-bubble', '#2f2f2f');

const lines = (vars) => [...vars].map(([name, value]) => `  ${name}: ${value};`).join('\n');
const css = `/* 自动生成（scripts/gen-official-theme.mjs，官方主题 ${version}），不要手改 */
:root {
${lines(root)}
${lines(new Map([...light, ...ours.light]))}
}
:root[data-theme='dark'] {
${lines(new Map([...dark, ...ours.dark]))}
}
`;
const out = join(HERE, '..', 'src', 'official', 'theme.css');
writeFileSync(out, css);
console.log(`写了 ${out}：浅色 ${light.size + root.size} 个、深色 ${dark.size} 个变量，换了配色 ${ours.light.size} 个（官方主题 ${version}）`);
