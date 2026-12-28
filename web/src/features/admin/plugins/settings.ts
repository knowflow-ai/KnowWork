/** 哪些预置插件有自己的设置。下一个带设置的插件在这里登记一行，列表、详情抽屉、插件页不用动。 */
import type { ComponentType } from 'react';
import { BrandingSettings } from './BrandingSettings';
import { WebSearchSettings } from './WebSearchSettings';

export const SETTINGS: Readonly<Record<string, ComponentType>> = {
  branding: BrandingSettings,
  'web-search': WebSearchSettings,
};

/** 有的在列表里给「配置」 */
export const hasSettings = (pluginKey: string): boolean => pluginKey in SETTINGS;
