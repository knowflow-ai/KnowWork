/** 个人设置「个人助理」的查询（AssistantTab.tsx；SettingsPage 据此决定显不显示这个标签）。 */
import { useQuery } from '@tanstack/react-query';
import { checkMyAssistant, fetchMyAssistants } from '../../api/assistant';
import type { ReadinessCheck } from '../admin/channels/readinessCheck';

export const MY_ASSISTANTS = ['me', 'assistant'] as const;

export const useMyAssistants = () =>
  useQuery({ queryKey: MY_ASSISTANTS, queryFn: fetchMyAssistants, retry: false });

/** 检查自己的某个个人助理的配置（同渠道的 ReadinessView） */
export const myCheck = (botId: string): ReadinessCheck => ({
  queryKey: [...MY_ASSISTANTS, 'check', botId],
  check: () => checkMyAssistant(botId),
});
