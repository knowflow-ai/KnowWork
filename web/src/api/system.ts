/**
 * 系统级接口（server/src/knowwork_server/system/api.py）：生效的品牌、「品牌定制」插件的配置、系统信息。
 * 生效的品牌不用登录就能取（登录页也要显示）；配置与系统信息只给系统管理员。
 */
import { request } from './http';
import { isRecord, str } from './parse';

/** 主题色：默认黑白之外的几种预设（服务端 system/brand.py 的 THEMES），换哪些地方见 styles/theme.css */
export type ThemeColor = 'default' | 'blue' | 'green' | 'orange';

export const THEME_COLORS: readonly { readonly value: ThemeColor; readonly label: string }[] = [
  { value: 'default', label: '默认黑白' },
  { value: 'blue', label: '蓝' },
  { value: 'green', label: '绿' },
  { value: 'orange', label: '橙' },
];

export function themeColorOf(value: unknown): ThemeColor {
  return THEME_COLORS.find((t) => t.value === value)?.value ?? 'default';
}

export interface Brand {
  readonly name: string;
  /** 自定义 Logo 的地址；为空用默认的 KnowWork 叶子 K。 */
  readonly logoUrl: string | null;
  readonly theme: ThemeColor;
}

export const DEFAULT_BRAND: Brand = { name: 'KnowWork', logoUrl: null, theme: 'default' };
/**
 * 默认素材在 web/public/brand（叶子 K，同 KnowFlow 商标图的做法）：
 * - knowwork-mark.svg：四周留白的方形图标，自定义名称但没传 Logo 时用，也是 favicon；
 * - knowwork-k.svg：贴边的叶子 K，默认字样里直接当「Know」的首字母；
 * - knowwork-logo.svg：转成路径的横版，给文档、README 用；界面里的字样用网页文字渲染，小字号更清楚。
 */
export const DEFAULT_MARK = '/brand/knowwork-mark.svg';
export const DEFAULT_LETTER_K = '/brand/knowwork-k.svg';

/** 只认本站的 Logo 地址，免得被塞进外链 */
function ownLogo(value: unknown): string | null {
  const url = str(value);
  return url?.startsWith('/api/brand/logo') ? url : null;
}

export function parseBrand(value: unknown): Brand {
  if (!isRecord(value)) return DEFAULT_BRAND;
  return {
    name: str(value.name)?.trim() || DEFAULT_BRAND.name,
    logoUrl: ownLogo(value.logo_url),
    theme: themeColorOf(value.theme),
  };
}

export async function getBrand(): Promise<Brand> {
  return parseBrand(await request<unknown>('/api/brand', { quietUnauthorized: true }));
}

export async function checkSystemAdmin(): Promise<boolean> {
  const body = await request<unknown>('/api/system/check');
  return isRecord(body) && body.allowed === true;
}

export interface ExtensionInfo {
  readonly name: string;
  readonly enabled: boolean;
  /** 没启用的原因 */
  readonly reason: string | null;
}

export interface SystemInfo {
  readonly knowwork: string;
  readonly dsh: string | null;
  readonly database: string | null;
  /** 授权状态，一句话 */
  readonly license: string | null;
  /** 装了的扩展模块；开源版为空 */
  readonly extensions: readonly ExtensionInfo[];
}

function extensionOf(value: unknown): ExtensionInfo | undefined {
  if (!isRecord(value)) return undefined;
  const name = str(value.name);
  if (!name) return undefined;
  return { name, enabled: value.enabled === true, reason: str(value.reason) ?? null };
}

export async function getSystemInfo(): Promise<SystemInfo> {
  const body = await request<unknown>('/api/system/info');
  const record = isRecord(body) ? body : {};
  const extensions = Array.isArray(record.extensions) ? record.extensions : [];
  return {
    knowwork: str(record.knowwork) ?? '未知',
    dsh: str(record.dsh) ?? null,
    database: str(record.database) ?? null,
    license: str(record.license) ?? null,
    extensions: extensions.map(extensionOf).filter((item): item is ExtensionInfo => item !== undefined),
  };
}

export const MAX_BRAND_NAME = 40;
export const MAX_LOGO_BYTES = 512 * 1024;
export const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'] as const;

/** 名称留空表示恢复默认；超长或带尖括号由这里先拦一道，服务端还会再校验。 */
export function validateBrandName(name: string): string | null {
  const value = name.trim();
  if (value.length > MAX_BRAND_NAME) return `名称不能超过 ${MAX_BRAND_NAME} 个字`;
  if (/[<>]/.test(value)) return '名称里不能有尖括号';
  return null;
}

export function validateLogo(file: File): string | null {
  if (!LOGO_TYPES.includes(file.type as (typeof LOGO_TYPES)[number]))
    return 'Logo 只支持 PNG、JPEG、WebP 或 SVG';
  if (file.size > MAX_LOGO_BYTES) return 'Logo 不能超过 512 KB';
  return null;
}

export const MAX_PERSONA = 2000;

/** 配置里一起保存的几项文字；空串是没填（名称、介绍用默认的） */
export interface BrandText {
  readonly name: string;
  readonly theme: ThemeColor;
  /** 智能体介绍 */
  readonly persona: string;
}

/** 「品牌定制」插件里填的内容；停用时照样在，只是不生效 */
export interface BrandConfig extends BrandText {
  readonly enabled: boolean;
  readonly logoUrl: string | null;
  /** 没写智能体介绍时实际用的，按平台名称生成 */
  readonly defaultPersona: string;
}

function parseBrandConfig(value: unknown): BrandConfig {
  const record = isRecord(value) ? value : {};
  return {
    enabled: record.enabled === true,
    name: str(record.name) ?? '',
    theme: themeColorOf(record.theme),
    persona: str(record.persona) ?? '',
    logoUrl: ownLogo(record.logo_url),
    defaultPersona: str(record.default_persona) ?? '',
  };
}

const BRAND_PATH = '/api/system/brand';
/** 导出品牌包的下载地址 */
export const BRAND_PACKAGE_URL = `${BRAND_PATH}/package`;

const fileForm = (file: File): FormData => {
  const form = new FormData();
  form.append('file', file, file.name);
  return form;
};

export async function getBrandConfig(): Promise<BrandConfig> {
  return parseBrandConfig(await request<unknown>(BRAND_PATH));
}

export async function saveBrand({ name, theme, persona }: BrandText): Promise<BrandConfig> {
  const body = { name: name.trim() || null, theme, persona: persona.trim() || null };
  return parseBrandConfig(await request<unknown>(BRAND_PATH, { method: 'PUT', body }));
}

export async function uploadLogo(file: File): Promise<BrandConfig> {
  const form = fileForm(file);
  return parseBrandConfig(await request<unknown>(`${BRAND_PATH}/logo`, { method: 'PUT', form }));
}

export async function resetLogo(): Promise<BrandConfig> {
  return parseBrandConfig(await request<unknown>(`${BRAND_PATH}/logo`, { method: 'DELETE' }));
}

/** 整份换成品牌包里的 */
export async function importBrandPackage(file: File): Promise<BrandConfig> {
  const form = fileForm(file);
  return parseBrandConfig(await request<unknown>(BRAND_PACKAGE_URL, { method: 'POST', form }));
}
