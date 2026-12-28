/** 上次显示的品牌，记在本浏览器里：再打开时先用它，等服务端的取回来再换，换过品牌的客户不会先看到默认名称和 Logo。 */
import { parseBrand, type Brand } from '../../api/system';

const KEY = 'kw.brand';

export function rememberBrand(brand: Brand): void {
  try {
    const value = { name: brand.name, logo_url: brand.logoUrl, theme: brand.theme };
    window.localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    // 存不下（隐私模式、存储被禁）就每次等服务端的
  }
}

export function storedBrand(): Brand | undefined {
  try {
    const saved = window.localStorage.getItem(KEY);
    return saved ? parseBrand(JSON.parse(saved)) : undefined;
  } catch {
    return undefined;
  }
}
