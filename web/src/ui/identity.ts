/**
 * 识别色（界面规范 1.7，2026-12-11 用户看设计稿定）：技能、插件卡片的图标块和专家头像各有一种颜色，不读字也分得开；
 * 原来全是同一个灰底，一屏卡片看着一样（用户说太素）。人建的东西按名字取色，同一个名字永远同一种，一列里相邻的
 * 自然错开；内置技能按用途给固定的（features/skills/marks.tsx）。颜色在 styles/tokens.css 的 --kw-id-*，
 * 样式在 ui.css 的 .kw-id-mark。靛蓝只留给知识库（--kw-kb-icon-*），不在这里面；主菜单图标不上色（用户否了）。
 */

export const IDENTITY_HUES = [
  'teal',
  'green',
  'amber',
  'sky',
  'violet',
  'blue',
  'orange',
  'rose',
  'pink',
] as const;

export type IdentityHue = (typeof IDENTITY_HUES)[number];

/** 名字 → 一种识别色（FNV-1a 散列，按 UTF-16 编码单元算，各端结果一致） */
export function hueOf(name: string): IdentityHue {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return IDENTITY_HUES[hash % IDENTITY_HUES.length] ?? 'teal';
}
