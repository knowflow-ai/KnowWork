/**
 * 文件页的右键菜单，登记进官方右键菜单（目标种类 file、directory，官方文件页的树行与标题行按这两种触发）。
 * 菜单项照官方：文件行是 open-in-app 的「在侧边栏打开 / 在 Finder 中显示 / 使用默认应用打开」加 file-actions 的
 * 「另存为…」，最后是 reference 的「添加到对话」（写成 @ 引用插进这段对话输入框的光标处，不发）；文件夹行是
 * 「在 Finder 中显示 / 复制文件夹路径」。来源给不出的操作不列；做不成的由官方菜单按 failureLabel 提示。
 */
import { contextMenus } from '../../official/contextMenu';
import { writeClipboard } from '../../official/primitives';
import { useComposerInbox } from '../chat/editRequest';
import { controller } from './pane';
import { fileAddressIn, folderOf, relativeTo, sourceOf } from './workspaceFiles';

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const REVEAL = MAC ? '在 Finder 中显示' : '在文件夹显示';

interface FileTarget {
  readonly sessionId: string;
  readonly path: string;
}

/** 树上的绝对路径换成相对工作文件夹的（来源的动作都按相对的收）；算不出就原样（来源也收绝对路径） */
function relativeOf(target: FileTarget): string {
  const folder = folderOf(target.sessionId);
  return (folder === undefined ? undefined : relativeTo(folder, target.path)) ?? target.path;
}

export function registerFileMenus(): () => void {
  const fileMenu = contextMenus.register({
    id: 'kw.files.file',
    target: 'file' as never,
    order: 100,
    resolve: (target: FileTarget) => {
      const files = sourceOf(target.sessionId);
      if (files === undefined) return [];
      const { sessionId } = target;
      const path = relativeOf(target);
      const { open, save, mention } = files;
      return [
        {
          id: 'open',
          label: '在侧边栏打开',
          run: () => {
            controller.openResourceIn(sessionId as never, fileAddressIn(sessionId, path));
          },
        },
        ...(open
          ? [
              {
                id: 'reveal',
                label: REVEAL,
                failureLabel: '无法显示文件位置，请重试',
                run: () => open(sessionId, path, 'reveal'),
              },
              {
                id: 'app',
                label: '使用默认应用打开',
                failureLabel: '没能打开这个文件',
                run: () => open(sessionId, path, 'app'),
              },
            ]
          : []),
        ...(save
          ? [
              {
                id: 'save',
                label: '另存为…',
                failureLabel: '无法保存文件，请检查源文件和目标位置后重试',
                run: () => save(sessionId, path),
              },
            ]
          : []),
        ...(mention
          ? [
              {
                id: 'mention',
                label: '添加到对话',
                separatorBefore: true,
                failureLabel: '无法添加文件，请返回对话后重试',
                run: async () => {
                  const text = await mention(sessionId, path);
                  useComposerInbox.getState().insert(sessionId, text);
                },
              },
            ]
          : []),
      ] as never;
    },
  });
  const folderMenu = contextMenus.register({
    id: 'kw.files.directory',
    target: 'directory' as never,
    order: 100,
    resolve: (target: FileTarget) => {
      const files = sourceOf(target.sessionId);
      if (files === undefined) return [];
      const { revealFolder } = files;
      return [
        ...(revealFolder
          ? [
              {
                id: 'reveal',
                label: REVEAL,
                failureLabel: '无法显示文件位置，请重试',
                run: () => revealFolder(target.sessionId, relativeOf(target)),
              },
            ]
          : []),
        {
          id: 'copy',
          label: '复制文件夹路径',
          failureLabel: '无法复制，请检查内容是否可用后重试',
          run: async () => {
            if (!(await writeClipboard(target.path))) throw new Error('复制失败');
            contextMenus.notify('已复制', true);
          },
        },
      ] as never;
    },
  });
  return () => {
    fileMenu();
    folderMenu();
  };
}
