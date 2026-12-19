/**
 * 一段对话里的插件界面（方案 tech-design-user-plugins §5.3、§5.5）：这段对话能用哪些插件界面、界面调操作交给谁、
 * 什么时候让右侧的界面刷新。对话视图算好放进 PluginSurfaceContext，右侧标签、回答下方的「打开」、输入框「+」都从这里取。
 *
 * - 有没有：这次构建带了插件界面运行时（扩展提供，runtime.ts）、来源给了 pluginTool（云端交业务服务、本机交桌面端）、
 *   这里能操作这段对话（别的电脑上的本机对话不行）、不是网页嵌入页，才去问业务服务这段对话有哪些；
 * - 调操作：先对一遍插件清单里有没有这个工具（真正的核对在业务服务、桌面端主进程），再交给来源；
 * - 刷新：对话里本插件的工具每做完一次，右侧标签推一次 tool-result 通知，界面自己重新拉数据。
 * - 等换上：来源给了 pluginsReady（本机对话）时，业务服务列出来、执行的一方还没换上的插件（创造模式刚装好的）先不列，记进
 *   waiting，隔一会儿再问，换上了照常列。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { readableError } from '../../api/http';
import { getPluginApp, listPluginUis, type PluginWithUi } from '../../api/pluginUis';
import type { ChatState } from '../chat/events/types';
import type { PluginTarget } from '../chat/hooks/paneTargets';
import type { ConversationActions } from '../chat/sources';
import { useEmbedMode } from '../embed/embedMode';
import type { CallToolResult } from './bridge';
import { PLUGIN_RUNTIME_BUILT } from './runtime';

export interface PluginSurface {
  /** 带界面的插件（打开、回答下方的提示、右侧标签都按它） */
  readonly plugins: readonly PluginWithUi[];
  /** 输入框 @ 里列的：这段对话里生效的全部插件，没界面的也在（@ 了这一问优先用它的工具） */
  readonly mentionable?: readonly PluginWithUi[];
  /** 刚装好、执行的一方还没换上的插件（编号）：不在 plugins 里，回答下方写「正在装上」 */
  readonly waiting?: readonly string[];
  /** 打开一个右侧标签类的界面（对话页给，见 useFileLinks 的 openPlugin）：回答下方的「打开」、输入框「+」里的插件用 */
  readonly open?: (target: PluginTarget) => void;
  readonly callTool: (
    plugin: PluginWithUi,
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<CallToolResult>;
  /** 以用户的名义往这段对话发一句；这里不能继续这段对话时没有 */
  readonly sendMessage?: (text: string) => Promise<void>;
  /** 各插件（编号）的工具在这段对话里做完了几次 */
  readonly finished: Readonly<Record<string, number>>;
}

export const PluginSurfaceContext = createContext<PluginSurface | undefined>(undefined);

export function usePluginSurfaceContext(): PluginSurface | undefined {
  return useContext(PluginSurfaceContext);
}

export const pluginUisKey = (conversationId: string) =>
  ['conversations', conversationId, 'plugin-uis'] as const;

/** 有插件等执行的一方换上时，隔多久再问一次（桌面端这一轮跑完一秒内开始重启，起来要几秒） */
const READY_POLL_MS = 1_500;

/** 同一份包（摘要）的界面源码不会变；没有摘要时按版本号认 */
export const pluginBuildOf = (plugin: PluginWithUi) => plugin.digest ?? plugin.version;

/** 界面的源码：按包的摘要缓存（创造模式里同名装回去时版本号常常不变，按版本号认会一直用旧代码，要刷新整页才更新） */
export function usePluginApp(plugin: PluginWithUi, uiId: string) {
  return useQuery({
    queryKey: ['plugin-app', plugin.id, pluginBuildOf(plugin), uiId],
    queryFn: () => getPluginApp(plugin.id, uiId),
    staleTime: Infinity,
  });
}

/** 各插件的工具做完了几次：工具名到插件编号对上，做完（成功、失败）的才算 */
export function countFinished(
  state: ChatState,
  plugins: readonly PluginWithUi[],
): Readonly<Record<string, number>> {
  const owners = new Map<string, string[]>();
  for (const plugin of plugins)
    for (const tool of plugin.tools) owners.set(tool, [...(owners.get(tool) ?? []), plugin.id]);
  const counts: Record<string, number> = {};
  for (const runId of state.runOrder)
    for (const step of state.runs[runId]?.steps ?? []) {
      if (step.status !== 'done' && step.status !== 'error') continue;
      for (const id of owners.get(step.name) ?? []) counts[id] = (counts[id] ?? 0) + 1;
    }
  return counts;
}

export function usePluginSurface(
  conversationId: string,
  actions: ConversationActions,
  state: ChatState,
  sendMessage: ((text: string) => Promise<void>) | undefined,
  here: boolean,
): PluginSurface | undefined {
  const mode = useEmbedMode();
  const pluginTool = actions.pluginTool;
  const enabled = PLUGIN_RUNTIME_BUILT && here && mode.plugins && pluginTool !== undefined;
  const listing = useQuery({
    queryKey: pluginUisKey(conversationId),
    queryFn: () => listPluginUis(conversationId),
    enabled,
    staleTime: 60_000,
  });
  // 清单里有没界面的插件（给输入框 @ 用）；打开、提示、标签只看带界面的
  const all = useMemo(() => listing.data?.plugins ?? [], [listing.data]);
  const listed = useMemo(() => all.filter((plugin) => plugin.ui.length > 0), [all]);
  // 执行的一方装着哪些（只有新插件要过一会儿才换上的来源给）；还不知道时按都装着算
  const pluginsReady = actions.pluginsReady;
  const waitingOf = (loaded: readonly string[] | undefined) =>
    loaded === undefined
      ? []
      : listed.filter((plugin) => !loaded.includes(plugin.name)).map((plugin) => plugin.id);
  const ready = useQuery({
    queryKey: ['conversations', conversationId, 'plugins-ready'],
    queryFn: () => pluginsReady!(),
    enabled: enabled && pluginsReady !== undefined && listed.length > 0,
    refetchInterval: (query) => (waitingOf(query.state.data).length > 0 ? READY_POLL_MS : false),
  });
  const waitingKey = waitingOf(ready.data).join('\n');
  const waiting = useMemo(() => (waitingKey ? waitingKey.split('\n') : []), [waitingKey]);
  const plugins = useMemo(() => listed.filter((plugin) => !waiting.includes(plugin.id)), [listed, waiting]);
  const mentionable = useMemo(() => all.filter((plugin) => !waiting.includes(plugin.id)), [all, waiting]);
  const callTool = useCallback(
    async (plugin: PluginWithUi, tool: string, args: Readonly<Record<string, unknown>>) => {
      if (!pluginTool) throw new Error('这里不能用插件界面');
      if (!plugin.tools.includes(tool)) throw new Error(`插件没有声明「${tool}」这个操作`);
      try {
        return await pluginTool(conversationId, {
          pluginId: plugin.id,
          plugin: plugin.name,
          tool,
          arguments: args,
        });
      } catch (error) {
        throw new Error(readableError(error, '插件的操作没能完成，请稍后再试'), { cause: error });
      }
    },
    [pluginTool, conversationId],
  );
  // 每一轮结束重新取一次清单：创造模式里刚装好的插件，回答下方马上能「打开」
  const ended = state.runOrder.filter((runId) => state.runs[runId]?.endedAt !== undefined).length;
  const endedBefore = useRef(ended);
  const refetch = listing.refetch;
  const refetchReady = ready.refetch;
  const asksReady = pluginsReady !== undefined;
  useEffect(() => {
    if (ended === endedBefore.current) return;
    endedBefore.current = ended;
    if (!enabled) return;
    void refetch();
    if (asksReady) void refetchReady();
  }, [ended, enabled, refetch, refetchReady, asksReady]);
  // 每个事件都会换一份 state：数完拼成串再比，次数没变就还是同一份，界面不跟着重渲染
  const counted = JSON.stringify(countFinished(state, plugins));
  const finished = useMemo(() => JSON.parse(counted) as Record<string, number>, [counted]);
  return useMemo(
    () =>
      enabled && (mentionable.length > 0 || waiting.length > 0)
        ? {
            plugins,
            mentionable,
            ...(waiting.length > 0 ? { waiting } : {}),
            callTool,
            finished,
            ...(sendMessage ? { sendMessage } : {}),
          }
        : undefined,
    [enabled, plugins, mentionable, waiting, callTool, finished, sendMessage],
  );
}

/** 插件的界面（第一个，在右侧标签里打开）；没有就是 undefined */
export const panelOf = (plugin: PluginWithUi) => plugin.ui[0];

/**
 * 插件给人看的名字：作者写了标题就用标题；没写时业务服务拿包名顶上（例如造出来的 kw-made-…，给人看没意义），这时用 fallback
 * （例如界面的标题），再没有才用包名。own 为真时只要作者写的，没写返回 undefined（例如菜单里的副标题，没有就不显示）。
 */
export function pluginTitle(
  plugin: { readonly title: string; readonly name: string },
  fallback?: string,
): string;
export function pluginTitle(
  plugin: { readonly title: string; readonly name: string },
  fallback: undefined,
  own: true,
): string | undefined;
export function pluginTitle(
  plugin: { readonly title: string; readonly name: string },
  fallback?: string,
  own = false,
): string | undefined {
  const written = plugin.title && plugin.title !== plugin.name ? plugin.title : undefined;
  return written ?? (own ? undefined : (fallback ?? plugin.name));
}
