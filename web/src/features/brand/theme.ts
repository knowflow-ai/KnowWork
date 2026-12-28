/**
 * 主题色：「品牌定制」里给全公司选的（品牌的 theme），设在根元素的 data-kw-theme 上，styles/theme.css 按它换颜色；
 * 默认黑白时不设。上次用的记在本浏览器里，页面一打开先套上，免得取到品牌之前先闪一下黑白。
 */
import { themeColorOf, type ThemeColor } from '../../api/system';

const KEY = 'kw.theme';

function setRoot(theme: ThemeColor): void {
  const root = document.documentElement;
  if (theme === 'default') delete root.dataset.kwTheme;
  else root.dataset.kwTheme = theme;
}

export function applyTheme(theme: ThemeColor): void {
  setRoot(theme);
  try {
    window.localStorage.setItem(KEY, theme);
  } catch {
    // 存不下（隐私模式、存储被禁）就只在本页有效，下次打开取到品牌再套
  }
}

/** main.tsx 渲染之前调：套上次的主题色 */
export function applyStoredTheme(): void {
  try {
    setRoot(themeColorOf(window.localStorage.getItem(KEY)));
  } catch {
    // 读不了存储就先用默认的黑白
  }
}
