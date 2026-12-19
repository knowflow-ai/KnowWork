/**
 * 官方图标是 <svg><use href="#dsw-icon-…"/></svg>，图形在一张注入到页面里的雪碧图上：页面启动时调一次官方主题包的
 * installIconSprite（给它一个只有 effect、on 的最小上下文：effect 立刻执行，不跟官方插件的生命周期）。
 * 以后要换成我们组件库的图标，也经它的第二个参数（按图标编号替换图形）。
 */
import { installIconSprite } from '@deepseek-ai/dsh-client-ui-theme/src/client/icon-sprite.ts';

let installed = false;

export function installOfficialIcons(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  const context = { effect: (run: () => unknown) => run(), on: () => () => undefined };
  installIconSprite(context as unknown as Parameters<typeof installIconSprite>[0], undefined);
}
