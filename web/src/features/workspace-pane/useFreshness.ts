/**
 * 文件标签跟着文件变，照官方文件预览（dsh-client-ui-sidebar-documentpreview 0.2.3-alpha.4 的 TextPreview：元数据的版本号
 * 变了、开着自动刷新（官方默认开、开关藏着）就重新读；读不到元数据时在头部上方说一句、已经读到的内容留着）：
 * - 打开时先问一次版本号记下；来源说可能变了（云端每轮回答结束、本机文件夹有变化）再问，版本号不一样才重新读，
 *   所以 Office 转 PDF 这种不会每轮都重转；
 * - 文件不在了（'gone'）返回 true，标签在头部上方说一句；又找到了就收起；
 * - 说不上（null：云端容器没起，里面的文件不会自己变；旧版桌面端）或这一次没问到（网络、服务端忙）时不动。
 */
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { FileVersion } from '../../api/workspaceFiles';
import type { PreviewFile } from '../preview/FilePreview';

export function useFreshness(file: PreviewFile, reload: () => void, enabled: boolean): boolean {
  const [gone, setGone] = useState(false);
  const known = useRef<string | undefined>(undefined);
  // 问到的版本号怎么处理：第一次只记下；之后不一样才重新读
  const settle = useEffectEvent((first: boolean, answer: FileVersion) => {
    if (answer === 'gone') {
      setGone(true);
      return;
    }
    setGone(false);
    if (answer === null) return;
    if (!first && known.current !== undefined && known.current !== answer.version) reload();
    known.current = answer.version;
  });
  const versionOf = useEffectEvent(() => file.freshness?.version() ?? Promise.resolve(null));
  const follow = useEffectEvent((listener: () => void) => file.freshness?.watch(listener));
  const following = enabled && file.freshness !== undefined;
  useEffect(() => {
    if (!following) return undefined;
    let active = true;
    known.current = undefined;
    const ask = (first: boolean) => {
      versionOf().then(
        (answer) => {
          if (active) settle(first, answer);
        },
        () => undefined,
      );
    };
    ask(true);
    const stop = follow(() => ask(false));
    return () => {
      active = false;
      stop?.();
    };
  }, [following, file.id]);
  return gone;
}
