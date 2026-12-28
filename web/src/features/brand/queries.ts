/** 品牌与系统管理员判定的查询。品牌取不到时用默认的 KnowWork，界面不因此报错。 */
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { checkSystemAdmin, DEFAULT_BRAND, getBrand, type Brand } from '../../api/system';
import { rememberBrand, storedBrand } from './remembered';
import { applyTheme } from './theme';

export const BRAND_KEY = ['brand'] as const;
/** 「品牌定制」插件里填的内容（只有系统管理员取得到） */
export const BRAND_CONFIG_KEY = ['system', 'brand'] as const;
export const SYSTEM_ADMIN_KEY = ['system', 'check'] as const;

function useBrandQuery() {
  return useQuery({
    queryKey: BRAND_KEY,
    queryFn: getBrand,
    staleTime: 5 * 60_000,
    retry: false,
    // 取到之前先用上次的，不闪一下默认品牌
    placeholderData: storedBrand,
  });
}

/** 第一次打开、还没取到时：名称空着，标识先不显示（BrandMark），免得闪一下默认品牌 */
const PENDING: Brand = { ...DEFAULT_BRAND, name: '' };

export function useBrand(): Brand {
  const query = useBrandQuery();
  return query.data ?? (query.isError ? DEFAULT_BRAND : PENDING);
}

export function useIsSystemAdmin() {
  return useQuery({ queryKey: SYSTEM_ADMIN_KEY, queryFn: checkSystemAdmin, staleTime: 60_000, retry: false });
}

/** 浏览器标签页的标题与图标跟着品牌走；自定义了 Logo 就用它当 favicon。主题色也在这里套（侧栏、管理后台、登录页都调它）。 */
export function useBrandHead(): void {
  const brand = useBrand();
  // 取到品牌才套：取到之前（和取失败时）留着页面打开时套上的上次那种，不先退回黑白
  const { data, isPlaceholderData } = useBrandQuery();
  const theme = data?.theme;
  useEffect(() => {
    if (data && !isPlaceholderData) rememberBrand(data);
  }, [data, isPlaceholderData]);
  useEffect(() => {
    if (theme) applyTheme(theme);
  }, [theme]);
  useEffect(() => {
    if (!brand.name) return;
    document.title = brand.name;
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!icon) return;
    icon.href = brand.logoUrl ?? '/favicon.svg';
    if (brand.logoUrl) icon.removeAttribute('type');
    else icon.type = 'image/svg+xml';
  }, [brand.name, brand.logoUrl]);
}
