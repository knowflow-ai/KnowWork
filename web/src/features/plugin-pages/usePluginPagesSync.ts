/** 跟着业务服务的列表加载、撤掉插件页面。左栏所在的外壳加载自己用得上的；管理后台的「侧栏菜单」加载空间里上架的全部（shelf）。 */
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listPluginPages, listShelfPages, type PluginPage } from '../../api/pluginPages';
import { currentWorkspaceId } from '../../stores/workspace';
import { pluginInstaller } from '../plugins/installer';
import { notLoaded, usePluginPages } from './store';

export const pluginPagesKey = () => ['plugin-pages', currentWorkspaceId()] as const;

/** 叫运行环境加载过插件没有。不能看它起没起来：还在下载时就要撤掉的，也得排进去撤 */
let used = false;

/** 换成这些插件页面。一个都没有、也没加载过时不下载运行环境 */
export async function showPluginPages(pages: readonly PluginPage[]): Promise<void> {
  if (pages.length === 0 && !used) {
    usePluginPages.setState({ loading: false });
    return;
  }
  used = true;
  try {
    const runtime = await import('./runtime');
    await runtime.syncPluginPages(pages);
  } catch (error) {
    notLoaded(error);
  }
}

/** 别人停用、上架了插件：回到这个页面时、每隔几分钟各问一次 */
const REFRESH_MS = 5 * 60_000;

export function usePluginPagesSync({ shelf = false }: { readonly shelf?: boolean } = {}): void {
  const { data, isError } = useQuery({
    queryKey: shelf ? [...pluginPagesKey(), 'shelf'] : pluginPagesKey(),
    queryFn: () => (shelf ? listShelfPages() : listPluginPages(pluginInstaller()?.call !== undefined)),
    staleTime: 30_000,
    refetchInterval: REFRESH_MS,
    refetchOnWindowFocus: true,
    retry: false,
  });
  useEffect(() => {
    if (data !== undefined) void showPluginPages(data);
    // 换了空间、新空间的列表没取到：上一个空间的插件不能留着
    else if (isError) void showPluginPages([]);
  }, [data, isError]);
  // 离开侧栏菜单设置就撤掉：里面有自己没装的，不能留在左栏里。加载、撤掉都排着做，回到左栏时再装上自己的
  useEffect(() => {
    if (!shelf) return undefined;
    return () => void showPluginPages([]);
  }, [shelf]);
}
