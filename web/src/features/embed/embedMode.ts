/**
 * 聊天组件在不在网页嵌入页里（服务端 channels/web.py）：嵌入页的访客不看运行详情（每一步的输入输出），也没有插件界面
 * （插件按人启用），服务端同样拦着。平常的网页端都打开。附件嵌入页也能带：服务端按账号 + 访客分开（公开访问的访客共用
 * 一个渠道账号），上传按访客限次。
 */
import { createContext, useContext } from 'react';

export interface EmbedMode {
  readonly inspect: boolean;
  readonly plugins: boolean;
}

export const NORMAL: EmbedMode = { inspect: true, plugins: true };
export const VISITOR: EmbedMode = { inspect: false, plugins: false };

export const EmbedModeContext = createContext<EmbedMode>(NORMAL);

export function useEmbedMode(): EmbedMode {
  return useContext(EmbedModeContext);
}
