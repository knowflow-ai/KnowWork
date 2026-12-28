/**
 * 图表用的颜色与字体：取组件库的设计变量（正文色、次要文字、分割线、底色、字体，以及画数据用的一组色），
 * 算成具体值交给图表库（designTokens.ts）。不引图表库，可以静态引。
 *
 * 画数据的色（2026-11-04 照设计稿）：一条线、一组柱子用蓝；几条线、饼图的几块依次用蓝、绿、橙、紫、粉、黄。
 * 不用红：红在界面里表示出错。色值是组件库的基础色板，深浅两种主题同一套。
 */
import { readDesignTokens, useDesignTokens } from './designTokens';

export interface ChartTokenValues {
  readonly text: string;
  readonly secondary: string;
  readonly tertiary: string;
  readonly border: string;
  readonly surface: string;
  readonly font: string;
  /** 画数据的一组色，第一个是只有一组数据时用的 */
  readonly palette: readonly string[];
}

const TOKENS = {
  text: ['--color-text', 'rgb(13, 13, 13)'],
  secondary: ['--color-text-secondary', 'rgb(93, 93, 93)'],
  tertiary: ['--color-text-tertiary', 'rgb(143, 143, 143)'],
  border: ['--color-border-subtle', 'rgba(13, 13, 13, 0.08)'],
  surface: ['--color-surface', 'rgb(255, 255, 255)'],
  font: ['--font-sans', 'system-ui, sans-serif', 'fontFamily'],
} as const;

const PALETTE = {
  blue: ['--blue-400', '#0285ff'],
  green: ['--green-500', '#00a240'],
  orange: ['--orange-500', '#e25507'],
  purple: ['--purple-500', '#8046d9'],
  pink: ['--pink-500', '#e04c91'],
  yellow: ['--yellow-500', '#e0ac00'],
} as const;

const readTokens = (): ChartTokenValues => ({
  ...readDesignTokens(TOKENS),
  palette: Object.values(readDesignTokens(PALETTE)),
});

/** 组件库的颜色与字体；主题（data-theme、系统深浅色）变了重取 */
export const useChartTokens = (): ChartTokenValues => useDesignTokens(readTokens);
