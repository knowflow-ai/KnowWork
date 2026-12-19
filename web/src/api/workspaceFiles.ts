/**
 * 云端对话的文件页（业务服务转给宿主上的官方工作区文件，读会话容器）：列一个目录、全工作区按名字或路径搜，以及文件标签
 * 看文件变没变的版本号（官方 stat，不读内容）。
 * 容器还没起（没跑过命令、被空闲回收了）时服务端不为看一眼去起它，started 为 false，列、搜的是这段对话交付过的文件。
 */
import { ApiError, request, seg } from './http';
import { isRecord, listOf, str } from './parse';
import { workspacePath } from './workspace';

export type WorkspaceEntryType = 'file' | 'directory' | 'other';

/**
 * 一个文件的新旧（官方 workspaceFiles/stat）：版本号只拿来比，变了就是文件改过；'gone' 是文件不在了；null 是说不上
 * （云端容器没起：里面的文件不会自己变；旧版桌面端没有这一项）。文件标签据此决定要不要重新读。
 */
export type FileVersion = { readonly version: string } | 'gone' | null;

export interface WorkspaceEntry {
  readonly name: string;
  readonly type: WorkspaceEntryType;
  readonly size?: number;
}

export interface WorkspaceListing {
  /** 这一层相对工作目录的写法，根是空串 */
  readonly path: string;
  readonly entries: readonly WorkspaceEntry[];
  readonly truncated: boolean;
  readonly started: boolean;
}

/** 全工作区搜索（照官方 WorkspaceFileSearchRequest）：不带 / 时比名字，带 / 时比相对路径，不分大小写 */
export interface WorkspaceSearchRequest {
  readonly query: string;
  readonly excludedPaths: readonly string[];
  readonly includeHidden: boolean;
  readonly respectGitignore: boolean;
}

export interface WorkspaceMatch {
  /** 相对工作目录，前后不带 / */
  readonly path: string;
  readonly type: WorkspaceEntryType;
}

export interface WorkspaceSearchAnswer {
  readonly matches: readonly WorkspaceMatch[];
  /** 匹配的太多，只给了前面一部分 */
  readonly truncated: boolean;
  /** 文件太多或有目录读不了，没搜完 */
  readonly incomplete: boolean;
}

const TYPES: readonly WorkspaceEntryType[] = ['file', 'directory', 'other'];
const typeOf = (value: unknown): WorkspaceEntryType =>
  TYPES.includes(value as WorkspaceEntryType) ? (value as WorkspaceEntryType) : 'other';

function entryOf(value: unknown): WorkspaceEntry | undefined {
  if (!isRecord(value)) return undefined;
  const name = str(value.name);
  if (!name) return undefined;
  const size = typeof value.size === 'number' && value.size >= 0 ? value.size : undefined;
  return { name, type: typeOf(value.type), ...(size === undefined ? {} : { size }) };
}

function matchOf(value: unknown): WorkspaceMatch | undefined {
  if (!isRecord(value)) return undefined;
  const path = str(value.path);
  return path ? { path, type: typeOf(value.type) } : undefined;
}

const filesPath = (conversationId: string, action: 'list' | 'search' | 'stat') =>
  workspacePath(`/conversations/${seg(conversationId)}/files/${action}`);

export async function listWorkspace(
  conversationId: string,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceListing> {
  const body = await request<unknown>(filesPath(conversationId, 'list'), { query: { path }, signal });
  const record = isRecord(body) ? body : {};
  return {
    path: str(record.path) ?? path,
    entries: listOf(record.entries, entryOf),
    truncated: record.truncated === true,
    started: record.started === true,
  };
}

/** 文件标签看文件变没变：服务端回 404 是文件不在了 */
export async function statWorkspaceFile(conversationId: string, path: string): Promise<FileVersion> {
  try {
    const body = await request<unknown>(filesPath(conversationId, 'stat'), { query: { path } });
    const version = isRecord(body) ? str(body.version) : undefined;
    return version ? { version } : null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return 'gone';
    throw error;
  }
}

export async function searchWorkspace(
  conversationId: string,
  search: WorkspaceSearchRequest,
  signal?: AbortSignal,
): Promise<WorkspaceSearchAnswer> {
  const body = await request<unknown>(filesPath(conversationId, 'search'), {
    method: 'POST',
    body: search,
    signal,
  });
  const record = isRecord(body) ? body : {};
  return {
    matches: listOf(record.matches, matchOf),
    truncated: record.truncated === true,
    incomplete: record.incomplete === true,
  };
}
