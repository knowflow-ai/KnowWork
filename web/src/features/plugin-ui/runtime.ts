/**
 * 插件界面运行时的代码（约 4MB）：页面同源取一次，内联进沙箱的文档（sandbox.ts 的 appDocument）。
 *
 * 运行时由扩展提供（编译、运行界面的那一层；页面这边的沙箱、桥、右侧标签是接口），构建时按扩展包里的入口单独打包
 * （vite.config.ts 的 pluginRuntime）。开源构建没有运行时，地址是空的：PLUGIN_RUNTIME_BUILT 为假，页面上不出插件界面的入口
 * （对话里的 usePluginSurface、新对话页「+」、插件页的「打开」都看它）。
 *
 * 不让沙箱自己用 <script src> 下载：沙箱是不透明来源，浏览器对它不用 HTTP 缓存，每打开一次界面、每次全屏都重新下载一份。
 * 页面这边取：线上是 /assets/ 下带哈希的文件（网关长期缓存、压缩），刷新页面也走浏览器缓存；取到的留在页面里，
 * 这个页面上再开界面不用再取。桌面端主窗口同源走自定义协议，一样取得到。
 */
import { useQuery } from '@tanstack/react-query';
import runtimeUrl from 'virtual:knowwork-plugin-runtime';

/** 这次构建带没带插件界面运行时（扩展提供）：没带时插件照常能装、能用工具，只是界面打不开，页面不给入口 */
export const PLUGIN_RUNTIME_BUILT = runtimeUrl !== '';

async function fetchRuntime(): Promise<string> {
  const response = await fetch(runtimeUrl);
  if (!response.ok) throw new Error(`插件界面运行时没取到（${response.status}），请刷新页面再试`);
  return response.text();
}

export function usePluginRuntime() {
  return useQuery({
    queryKey: ['plugin-runtime', runtimeUrl],
    queryFn: fetchRuntime,
    enabled: PLUGIN_RUNTIME_BUILT,
    // 带哈希的地址内容不会变；几 MB，取到就一直留着
    staleTime: Infinity,
    gcTime: Infinity,
  });
}
