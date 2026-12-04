/**
 * 新对话页能选的会话预设（插槽 chat.presets，例如造插件的创造模式）：扩展登记了 available 的，先问这个人现在能不能用，
 * 能用才列进回答方式下拉（不然做到最后一步才发现用不了）。能不能用按在哪执行问（server：在业务服务上执行），
 * 例如创造模式在云端要能装给云端对话、在本机要能装给本机对话。
 */
import { useQueries } from '@tanstack/react-query';
import { slotItems, type ChatPresetItem } from '../../slots/registry';
import { useWorkspaceStore } from '../../stores/workspace';

const STALE_MS = 60_000;

export function useChatPresets(server: boolean): readonly ChatPresetItem[] {
  const workspaceId = useWorkspaceStore((s) => s.id);
  const items = slotItems('chat.presets');
  const checks = useQueries({
    queries: items.map((item) => ({
      queryKey: ['chat-preset-available', workspaceId, item.key, server],
      queryFn: () => (item.available ? item.available(server) : Promise.resolve(true)),
      staleTime: STALE_MS,
    })),
  });
  return items.filter((_, index) => checks[index]?.data === true);
}
