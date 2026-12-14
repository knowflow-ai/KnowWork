/**
 * 技能卡片的图标和识别色（ui/identity.ts）：内置技能按用途给固定的图形和颜色（Word 蓝、表格绿、PPT 橙……，和文件图标的
 * 配色一个意思），一眼认得出是干什么的；别的技能都是闪电，按名字取色。2026-12-11 用户看设计稿定。
 * 内置技能改了名字这里对不上，就退回闪电加按名字取色，不影响使用。
 */
import type { ReactNode } from 'react';
import {
  Bolt,
  FileDocument,
  FilePresentation,
  FileSpreadsheet,
  MagnifyingGlassSearch,
  Nodes,
} from '@openai/apps-sdk-ui/components/Icon';
import type { IdentityHue } from '../../ui/identity';

const BUNDLED: Readonly<Record<string, { readonly icon: ReactNode; readonly hue: IdentityHue }>> = {
  'office-docx': { icon: <FileDocument />, hue: 'blue' },
  'office-xlsx': { icon: <FileSpreadsheet />, hue: 'green' },
  'office-pptx': { icon: <FilePresentation />, hue: 'orange' },
  // 不用书本一类的图形：书本是知识库的（靛蓝底块），读文档用放大镜
  'read-document': { icon: <MagnifyingGlassSearch />, hue: 'sky' },
  diagram: { icon: <Nodes />, hue: 'pink' },
};

/** 卡片要的图形和颜色；颜色为空时由卡片按名字取 */
export function skillMark(
  name: string,
  bundled: boolean,
): { readonly icon: ReactNode; readonly hue?: IdentityHue } {
  const known = bundled ? BUNDLED[name] : undefined;
  return known ?? { icon: <Bolt /> };
}
