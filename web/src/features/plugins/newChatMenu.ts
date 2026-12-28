/**
 * 新对话页输入框 @ 里的插件。云端：这时还没有对话，按已安装的列出能在云端用的（rows.ts 的 usableInCloud）。
 * 本机：新对话页备着空白对话（来源的 useDraft），按它列（同会话页，列这台电脑上的插件）。
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listConversationPlugins, type ConversationPlugin } from '../../api/pluginPages';
import { listMyUploads } from '../../api/plugins';
import { currentWorkspaceId } from '../../stores/workspace';
import { myUploadsKey } from '../admin/plugins/queries';
import { useEmbedMode } from '../embed/embedMode';
import { conversationPluginsKey } from './conversationPlugins';
import { usableInCloud } from './rows';
import { pluginTitle } from './title';

const NONE: readonly ConversationPlugin[] = [];

/** ready：来源能发了才列；draft 是本机新对话页备着的空白对话，不给按云端列 */
export function useNewChatPlugins(ready: boolean, draft?: string): readonly ConversationPlugin[] {
  const { plugins: allowed } = useEmbedMode();
  const enabled = ready && allowed;
  const uploads = useQuery({
    queryKey: myUploadsKey(currentWorkspaceId()),
    queryFn: listMyUploads,
    enabled: enabled && draft === undefined,
  }).data;
  const local = useQuery({
    queryKey: conversationPluginsKey(draft ?? ''),
    queryFn: () => listConversationPlugins(draft ?? ''),
    enabled: enabled && draft !== undefined,
    staleTime: 60_000,
  }).data;
  return useMemo(() => {
    if (!enabled) return NONE;
    if (draft !== undefined) return local ?? NONE;
    return (uploads?.plugins ?? [])
      .filter((upload) => usableInCloud(upload, uploads?.cloudAvailable ?? false))
      .map((upload) => ({
        id: upload.id,
        name: upload.name,
        title: pluginTitle(upload),
        tools: upload.tools,
      }));
  }, [enabled, draft, local, uploads]);
}
