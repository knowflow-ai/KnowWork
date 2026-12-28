/**
 * 一段对话里能用的插件：输入框 @ 里列的、回答下方的「打开」都按它（对话视图放进 ConversationPluginsContext）。
 *
 * - 打开：登记了右侧标签的在这段对话右边打开，只有整页的去那一页（插件页面自己登记了什么看 plugin-pages/store.ts）；
 * - 等换上：来源给了 pluginsReady（本机对话）时，业务服务列出来、执行的一方还没换上的（创造模式刚装好的）先不列，记进
 *   waiting，隔一会儿再问，换上了照常列；
 * - 别的电脑上的本机对话、网页嵌入页没有。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { listConversationPlugins, type ConversationPlugin } from '../../api/pluginPages';
import type { ChatState } from '../chat/events/types';
import type { ConversationActions } from '../chat/sources';
import { useEmbedMode } from '../embed/embedMode';
import { pluginPath, usePluginPages } from '../plugin-pages/store';
import { pluginPagesKey } from '../plugin-pages/usePluginPagesSync';
import { openPluginTabIn } from '../workspace-pane/pane';
import { rememberPluginConversation } from './recent';

export interface ConversationPlugins {
  readonly plugins: readonly ConversationPlugin[];
  /** 刚装好、执行的一方还没换上的（编号）：不在 plugins 里，回答下方写「正在装上」 */
  readonly waiting: readonly string[];
  /** 在这段对话右边打开它；没有右侧标签的（或还没换上）是空 */
  readonly paneOpener: (id: string) => (() => void) | undefined;
  /** 打开它的界面：右侧标签优先，没有就去它的整页；没有界面是空 */
  readonly opener: (id: string) => (() => void) | undefined;
}

export const ConversationPluginsContext = createContext<ConversationPlugins | undefined>(undefined);
export const useConversationPluginsContext = () => useContext(ConversationPluginsContext);

export const conversationPluginsKey = (conversationId: string) =>
  ['conversations', conversationId, 'plugins'] as const;

/** 有插件等执行的一方换上时，隔多久再问一次（桌面端这一轮跑完一秒内开始换，要几秒） */
const READY_POLL_MS = 1_500;
const NONE: readonly ConversationPlugin[] = [];

export function useConversationPlugins(
  conversationId: string,
  actions: Pick<ConversationActions, 'pluginsReady'>,
  state: Pick<ChatState, 'runOrder' | 'runs'>,
  here: boolean,
): ConversationPlugins | undefined {
  const { plugins: allowed } = useEmbedMode();
  const enabled = here && allowed;
  const navigate = useNavigate();
  const client = useQueryClient();
  const { data: listed = NONE, refetch } = useQuery({
    queryKey: conversationPluginsKey(conversationId),
    queryFn: () => listConversationPlugins(conversationId),
    enabled,
    staleTime: 60_000,
  });
  // 还不知道装着哪些时按都装着算
  const { pluginsReady } = actions;
  const waitingOf = (loaded: readonly string[] | undefined) =>
    loaded === undefined
      ? []
      : listed.filter((plugin) => !loaded.includes(plugin.name)).map((plugin) => plugin.id);
  const { data: loaded, refetch: refetchReady } = useQuery({
    queryKey: ['conversations', conversationId, 'plugins-ready'],
    queryFn: () => pluginsReady!(),
    enabled: enabled && pluginsReady !== undefined && listed.length > 0,
    refetchInterval: (query) => (waitingOf(query.state.data).length > 0 ? READY_POLL_MS : false),
  });
  const waitingKey = waitingOf(loaded).join('\n');
  const waiting = useMemo(() => (waitingKey ? waitingKey.split('\n') : []), [waitingKey]);
  const plugins = useMemo(() => listed.filter((plugin) => !waiting.includes(plugin.id)), [listed, waiting]);

  // 每一轮结束重新取一次：创造模式里刚装好的插件，回答下方马上能「打开」，它的页面也跟着加载
  const ended = state.runOrder.filter((runId) => state.runs[runId]?.endedAt !== undefined).length;
  const endedBefore = useRef(ended);
  const asksReady = pluginsReady !== undefined;
  useEffect(() => {
    if (ended === endedBefore.current) return;
    endedBefore.current = ended;
    if (!enabled) return;
    void refetch();
    void client.invalidateQueries({ queryKey: pluginPagesKey() });
    if (asksReady) void refetchReady();
  }, [ended, enabled, refetch, refetchReady, asksReady, client]);

  const views = usePluginPages((pages) => pages.views);
  const usable = useCallback(
    (id: string) => (plugins.some((plugin) => plugin.id === id) ? views[id] : undefined),
    [plugins, views],
  );
  const paneOpener = useCallback(
    (id: string) => {
      const pane = usable(id)?.pane;
      if (pane === undefined) return undefined;
      return () => {
        // 插件页的「使用」先回到最近打开过它的那段对话
        rememberPluginConversation(id, conversationId);
        openPluginTabIn(conversationId, pane);
      };
    },
    [usable, conversationId],
  );
  const opener = useCallback(
    (id: string) => {
      const page = usable(id)?.page;
      return paneOpener(id) ?? (page === undefined ? undefined : () => void navigate(pluginPath(page)));
    },
    [usable, paneOpener, navigate],
  );
  return useMemo(
    () => (enabled && listed.length > 0 ? { plugins, waiting, paneOpener, opener } : undefined),
    [enabled, listed, plugins, waiting, paneOpener, opener],
  );
}
