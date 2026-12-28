/**
 * 文件页的数据：按对话登记这段对话的文件来源（sources.ts 的 ConversationFiles，对话页登记），把官方文件页业务面
 * （@deepseek-ai/dsh-client-ui-sidebar-files 0.4.0-rc.1 的 filesFace）要的三样换成来源的调用：
 * - 列一层（官方 createList 调远程 workspaceFiles.list）：官方按位置（绝对路径，另可带执行主机，我们只有一个、不带）列，我们换成相对工作文件夹交给来源；
 * - 搜索（官方 createSearch 调 workspaceFiles.search）：结果本来就是相对路径，原样交回；
 * - 跟着变化（官方 createWatch 跟 workspaceFiles.changes）：先报一次就绪（官方据此列第一次），之后来源说变了就报一次变化；
 *   来源跟不了时照官方的「不支持」错误码，官方只列一次、不报错。
 * 来源的错误（给人看的说明）包成官方的远程错误，目录树照官方显示「读取失败：…」。
 */
import { useSyncExternalStore } from 'react';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import {
  relativePathUnder,
  resolveWorkspacePath,
  sessionFileAddress,
} from '@deepseek-ai/dsh-util-workspace-path';
import type {
  ListWorkspaceDirectory,
  WatchWorkspaceDirectory,
} from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/face.ts';
import type { SearchWorkspace } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/search-workspace.ts';
import type { ConversationFiles } from '../chat/sources';

let sources: ReadonlyMap<string, ConversationFiles> = new Map();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** 对话页登记这段对话的文件来源；返回撤销（换了来源、离开对话时） */
export function bindWorkspaceFiles(conversationId: string, files: ConversationFiles): () => void {
  sources = new Map(sources).set(conversationId, files);
  listeners.forEach((listener) => listener());
  return () => {
    if (sources.get(conversationId) !== files) return;
    const next = new Map(sources);
    next.delete(conversationId);
    sources = next;
    listeners.forEach((listener) => listener());
  };
}

/** 这段对话列得出工作文件夹的来源（有文件页）；没有是 undefined */
export function useBrowsableFiles(conversationId: string): ConversationFiles | undefined {
  const files = useSyncExternalStore(subscribe, () => sources.get(conversationId));
  return files?.list === undefined ? undefined : files;
}

/** 这段对话登记的文件来源（右键菜单按它给动作）；没登记是 undefined */
export function sourceOf(conversationId: string): ConversationFiles | undefined {
  return sources.get(conversationId);
}

/** 这段对话的工作文件夹在执行那台电脑上的位置；还不知道是 undefined */
export function folderOf(conversationId: string): string | undefined {
  return sources.get(conversationId)?.folder?.get(conversationId);
}

/**
 * 宿主写法换成工作文件夹里的写法：云端对话里模型交付的文件、回答里的文件链接带的是宿主上的会话目录
 * （/sessions/<这段对话>/…，官方 present 交给业务服务的就是它），会话容器里同一个位置是工作文件夹（/workspace/…）。
 * 不换的话标签上显示的是宿主的内部路径，从文件页打开同一个文件又是另一个地址、另一个标签
 */
function inFolder(conversationId: string, path: string, folder: string | undefined): string {
  const host = `/sessions/${conversationId}`;
  if (folder === undefined || (path !== host && !path.startsWith(`${host}/`))) return path;
  return `${folder.replace(/\/+$/, '')}${path.slice(host.length)}`;
}

/**
 * 这段对话里一个文件的标签地址（官方 dsh-resource://file/session/…）：相对路径按工作文件夹补成绝对的，
 * 同一个文件从回答里的链接、文件页的树打开都是同一个地址、同一个标签（同官方 fileAddressFor）
 */
export function fileAddressIn(conversationId: string, path: string): string {
  const folder = folderOf(conversationId);
  return sessionFileAddress(
    conversationId,
    resolveWorkspacePath(folder, inFolder(conversationId, path, folder)),
  );
}

/** 文件标签上显示的路径：工作文件夹里的完整写法（相对路径补上工作文件夹，宿主写法换成工作文件夹的），同文件页 */
export function displayPathOf(conversationId: string, path: string): string {
  const folder = folderOf(conversationId);
  return resolveWorkspacePath(folder, inFolder(conversationId, path, folder));
}

let liveness: ReadonlyMap<string, boolean> = new Map();
const livenessListeners = new Set<() => void>();
const subscribeLiveness = (listener: () => void) => {
  livenessListeners.add(listener);
  return () => {
    livenessListeners.delete(listener);
  };
};

function noteLiveness(conversationId: string, live: boolean): void {
  if (liveness.get(conversationId) === live) return;
  liveness = new Map(liveness).set(conversationId, live);
  livenessListeners.forEach((listener) => listener());
}

/** 这段对话的工作目录现在在不在（最近一次列目录的结果）：false 时文件页列的是交付过的文件；还没列过是 undefined */
export function useWorkspaceLive(conversationId: string): boolean | undefined {
  return useSyncExternalStore(subscribeLiveness, () => liveness.get(conversationId));
}

/**
 * 文件标签地址里的路径 → 交给来源的写法：在工作文件夹里的换回相对路径（来源、业务服务、编辑器一直按相对路径收），
 * 不在里面的原样
 */
export function sourcePathOf(conversationId: string, path: string): string {
  const folder = folderOf(conversationId);
  // 宿主写法先换成工作文件夹里的（之前存在浏览器里的标签地址可能还是宿主写法），和新打开的同一个文件交给来源的一样
  const inside = inFolder(conversationId, path, folder);
  return (folder === undefined ? undefined : relativeTo(folder, inside)) || inside;
}

/** 树上的绝对路径 → 相对工作文件夹（根是空串）；不在工作文件夹里是 undefined */
export function relativeTo(folder: string, path: string): string | undefined {
  const root = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  const target = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return target === root ? '' : relativePathUnder(root, target);
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const failure = (error: unknown) =>
  ({
    ok: false,
    error:
      error instanceof RemoteError
        ? error
        : new RemoteError('gateway/internal' as never, messageOf(error), {} as never),
  }) as const;
const outside = () =>
  new RemoteError(
    'workspace-file/outside-workspace' as never,
    '这个目录不在这段对话的工作文件夹里',
    {} as never,
  );

/** 来源与相对路径：没有来源、路径在工作文件夹外都抛官方远程错误 */
function locate(sessionId: SessionId, path: string) {
  const files = sources.get(sessionId);
  const folder = files?.folder?.get(sessionId);
  if (files?.list === undefined || folder === undefined) {
    throw new RemoteError('gateway/internal' as never, '这段对话列不出工作文件', {} as never);
  }
  const relative = relativeTo(folder, path);
  if (relative === undefined) throw outside();
  return { files: { ...files, list: files.list }, relative };
}

export const listDirectory: ListWorkspaceDirectory = async (sessionId, { path }) => {
  try {
    const { files, relative } = locate(sessionId, path);
    const listing = await files.list(sessionId, relative);
    noteLiveness(sessionId, listing.live !== false);
    return { ok: true, value: { entries: listing.entries, truncated: listing.truncated } };
  } catch (error) {
    return failure(error);
  }
};

// 官方多给一个从哪个目录搜起，它只会是工作文件夹本身，来源本来就从那里搜
export const searchFiles: SearchWorkspace = async (sessionId, _location, request) => {
  const search = sources.get(sessionId)?.search;
  if (search === undefined) return failure(new Error('这里不能搜索文件'));
  try {
    return { ok: true, value: await search(sessionId, request) };
  } catch (error) {
    return failure(error);
  }
};

/** 等下一次变化或停下：有积压就马上回 */
function nextChange(state: { pending: number; wake?: () => void }, signal: AbortSignal): Promise<void> {
  if (state.pending > 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    state.wake = resolve;
  });
}

export const watchDirectory: WatchWorkspaceDirectory = async function* (sessionId, { path }, signal) {
  const { files, relative } = locate(sessionId, path);
  if (files.watch === undefined) {
    throw new RemoteError('workspace-file/watch-unsupported' as never, '这里不跟着文件变化', {} as never);
  }
  // 积压的变化数与唤醒：来源的回调只记一笔，生成器按自己的节奏取
  const state: { pending: number; wake?: () => void } = { pending: 0 };
  const wake = () => {
    const resume = state.wake;
    state.wake = undefined;
    resume?.();
  };
  const stop = files.watch(sessionId, relative, () => {
    state.pending += 1;
    wake();
  });
  signal.addEventListener('abort', wake, { once: true });
  try {
    yield 'ready';
    while (!signal.aborted) {
      await nextChange(state, signal);
      if (signal.aborted) return;
      if (state.pending > 0) {
        state.pending = 0;
        yield 'change';
      }
    }
  } finally {
    stop();
    signal.removeEventListener('abort', wake);
  }
};
