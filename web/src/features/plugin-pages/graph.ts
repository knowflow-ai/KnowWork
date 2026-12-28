/** 把业务服务给的插件列表换成官方加载器的启动清单（dsh-client-modules 的 WebBootGraph），并挑出加载不了的。 */
import { pluginCodeUrl, type PluginPage } from '../../api/pluginPages';

export interface Refused {
  readonly page: PluginPage;
  readonly reason: string;
}

/** 加载不了的先挑出来说清楚，别让官方加载器报一串看不懂的错 */
export function pagesToLoad(
  listed: readonly PluginPage[],
  provided: (module: string) => boolean,
): { readonly load: readonly PluginPage[]; readonly refused: readonly Refused[] } {
  const load: PluginPage[] = [];
  const refused: Refused[] = [];
  for (const page of listed) {
    const missing = page.external.filter((name) => !provided(name.replace(/\/client$/, '')));
    // 页面按服务名找后端（ctx.remote.<服务名>），两个插件重名就会调到别人那里
    const twin = page.service ? load.find((other) => other.service === page.service) : undefined;
    if (missing.length > 0) refused.push({ page, reason: `缺少组件：${missing.join('、')}` });
    else if (twin) refused.push({ page, reason: `后端的服务名「${page.service}」和「${twin.title}」重复了` });
    else load.push(page);
  }
  return { load, refused };
}

export function graphOf(pages: readonly PluginPage[]) {
  const entries = pages.map((page) => ({
    id: page.name,
    url: pluginCodeUrl(page),
    rev: page.digest,
    external: [...page.external],
    // 官方的样式隔离：插件写 h1、table 这类全局选择器也只作用在自己的内容上
    isolation: 'style' as const,
  }));
  return {
    rev: entries.map((entry) => `${entry.id}@${entry.rev}`).join(' '),
    entries,
    batches: entries.map(({ id, url, rev }) => ({ phase: 'application', url, rev, entries: [id] })),
  };
}
