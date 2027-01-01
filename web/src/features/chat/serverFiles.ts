/**
 * 云端对话里的文件（网页与桌面同一套）：业务服务按路径读——交付过的读收好的那份，没交付过的从会话沙箱现读；
 * Word、PPT 由服务端转 PDF；存到本机是浏览器下载。本机会话的同一组动作由桌面端扩展给（chat.sources）。
 * 文件页：业务服务转给宿主上的官方工作区文件列目录、搜索；容器里的文件变化没有推送，每轮回答结束时当作变了（turnEnds.ts）。
 * 文件标签按官方 stat 的版本号判断变没变，变了才重新读（Office 转 PDF 不用每轮重转）。
 */
import { conversationFileUrl } from '../../api/conversations';
import { requestBytes, requestFile, saveFile } from '../../api/http';
import { listWorkspace, searchWorkspace, statWorkspaceFile } from '../../api/workspaceFiles';
import { fileNameOf } from './components/fileLinks';
import type { ConversationFiles } from './sources';
import { onTurnEnd } from './turnEnds';

/** 会话容器里的工作目录（模型在容器里看到的也是它） */
export const SERVER_FOLDER = '/workspace';

export const SERVER_FILES: ConversationFiles = {
  read: (conversationId, path) => requestBytes(conversationFileUrl(conversationId, path)),
  pdf: (conversationId, path) => requestBytes(conversationFileUrl(conversationId, path, 'preview')),
  pdfRangeUrl: (conversationId, path) => conversationFileUrl(conversationId, path, 'preview'),
  save: async (conversationId, path) => {
    const file = await requestFile(conversationFileUrl(conversationId, path));
    saveFile(file.blob, file.filename ?? fileNameOf(path));
  },
  list: async (conversationId, path) => {
    const listing = await listWorkspace(conversationId, path);
    return {
      root: SERVER_FOLDER,
      path: listing.path,
      entries: listing.entries,
      truncated: listing.truncated,
      live: listing.started,
    };
  },
  search: (conversationId, request) => searchWorkspace(conversationId, request),
  watch: (conversationId, _path, listener) => onTurnEnd(conversationId, listener),
  stat: (conversationId, path) => statWorkspaceFile(conversationId, path),
  folder: { get: () => SERVER_FOLDER, subscribe: () => () => undefined },
};
