/**
 * 新对话页输入框「+」里的插件界面。云端：这时还没有对话，按「我的插件」列出能在云端打开的（同插件页的「打开」，见 rows.ts 的
 * openableInCloud）。本机：新对话页备着空白对话（来源的 useDraft），按它列（同会话页，列这台电脑上的插件）。
 * 选了由新对话页先建对话（本机在空白对话上开始），再进去在右边打开（ChatPage）。
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listMyUploads } from '../../api/plugins';
import { listPluginUis, type PluginWithUi } from '../../api/pluginUis';
import { PLUGIN_RUNTIME_BUILT } from '../plugin-ui/runtime';
import { pluginUisKey } from '../plugin-ui/surface';
import { currentWorkspaceId } from '../../stores/workspace';
import { myUploadsKey } from '../admin/plugins/queries';
import type { ComposerDraft, PluginMenu } from '../chat/components/Composer';
import type { PluginTarget } from '../chat/hooks/fileTabs';
import { useEmbedMode } from '../embed/embedMode';
import { openableInCloud } from './rows';

/** 选了一个界面：title 是界面的名字（新建的对话用它当标题），draft 是输入框里此刻的草稿 */
export type OpenFromNewChat = (target: PluginTarget, title: string, draft: ComposerDraft) => void;

/**
 * 不给 onOpen（来源还不能发）就没有；没有能打开的界面也没有（「+」就是添加文件）。draft 是本机新对话页备着的空白对话：
 * 给了按它列，不给按「我的插件」列云端能打开的
 */
export function useNewChatPluginMenu(
  onOpen: OpenFromNewChat | undefined,
  draft?: string,
): PluginMenu | undefined {
  const { plugins: allowed } = useEmbedMode();
  // 没有插件界面运行时（扩展提供，plugin-ui/runtime.ts）就不列，也不去问
  const enabled = PLUGIN_RUNTIME_BUILT && onOpen !== undefined && allowed;
  const uploads = useQuery({
    queryKey: myUploadsKey(currentWorkspaceId()),
    queryFn: listMyUploads,
    enabled: enabled && draft === undefined,
  });
  const onDevice = useQuery({
    queryKey: pluginUisKey(draft ?? ''),
    queryFn: () => listPluginUis(draft ?? ''),
    enabled: enabled && draft !== undefined,
    staleTime: 60_000,
  });
  const data = enabled && draft === undefined ? uploads.data : undefined;
  const local = enabled && draft !== undefined ? onDevice.data : undefined;
  const plugins = useMemo(
    () =>
      local
        ? local.plugins.filter((plugin) => plugin.ui.length > 0)
        : (data?.plugins ?? [])
            .filter((upload) => openableInCloud(upload, data?.cloudAvailable ?? false))
            .map((upload): PluginWithUi => ({
              id: upload.id,
              name: upload.name,
              title: upload.title || upload.name,
              version: upload.version,
              tools: upload.tools,
              ui: upload.ui,
            })),
    [data, local],
  );
  if (!onOpen || plugins.length === 0) return undefined;
  const titleOf = (target: PluginTarget) =>
    plugins.find((plugin) => plugin.id === target.plugin)?.ui.find((ui) => ui.id === target.ui)?.title ?? '';
  return {
    plugins,
    open: (target, draft) => onOpen(target, titleOf(target), draft),
  };
}
