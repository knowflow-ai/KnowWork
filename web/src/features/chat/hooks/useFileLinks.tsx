/**
 * 回答里的文件链接点开以后（照 DSH 官方）：在右侧工作区（features/workspace-pane，官方停靠面板）开一个文件标签，
 * 能编辑的是编辑器，别的是预览；同一个文件再点就聚焦已有的标签。文件在哪、怎么读、怎么转 PDF、怎么打开由对话的来源给
 * （sources.ts 的 ConversationFiles）。来源列得出工作目录时还有文件页（官方文件页，对话头上「文件」，网页 ⌘⌥P、桌面端 ⌘P）。
 * 插件界面、扩展登记的视图也在右侧工作区开标签。标签、分栏、浮窗、全屏、收起都由官方停靠面板管、按对话记在浏览器里；
 * 窄于 768px 时官方自动全屏。收起后对话头上有官方的展开按钮。
 */
import { useCallback, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { ViewTabBody, type PreviewFile } from '../../preview/FilePreview';
import { FileTab } from '../../workspace-pane/FileTab';
import { isEditableFormat } from '../../preview/previewKind';
import type { AttachmentSource, ConversationFiles } from '../sources';
import { readableError } from '../../../api/http';
import { toast } from '../../../ui/toastStore';
import type { FileOpener } from '../components/fileLinkContext';
import { fileNameOf, type FileTarget } from '../components/fileLinks';
import { FileActions } from '../components/FileActions';
import { editRequestText, useComposerInbox } from '../editRequest';
import { slotItems } from '../../../slots/registry';
import { ExpandPaneButton } from '../../workspace-pane/ExpandPaneButton';
import { FilesButton } from '../../workspace-pane/FilesButton';
import { openFileIn, openPluginIn, openViewIn } from '../../workspace-pane/pane';
import { bindWorkspaceFiles, displayPathOf } from '../../workspace-pane/workspaceFiles';
import {
  PaneContentProvider,
  WorkspacePane,
  type PaneContent,
  type PanePresentation,
} from '../../workspace-pane/WorkspacePane';
import { isExtensionTarget, type ExtensionTarget, type PluginTarget } from './paneTargets';

/** 右边这栏里的插件界面（features/plugin-ui 给）：标签的样子与内容 */
export interface PaneViews {
  readonly view: (target: PluginTarget) =>
    | {
        readonly name: string;
        readonly icon: ReactNode;
        readonly content: ReactNode;
        /** 标签条右端（窄屏是抽屉标题栏）的操作，例如插件界面的「全屏」 */
        readonly actions?: ReactNode;
      }
    | undefined;
}

/**
 * 这段对话里的文件：opener 交给回答正文与交付卡片（FileLinks），pane（右侧工作区）摆在对话右边，tools 放对话头上。
 * files 不给（还不知道在哪执行、别的电脑上看本机会话）时 opener 也不给，文件链接、卡片只显示文字。
 */
/** 绝对路径（POSIX 的 /…、Windows 的盘符） */
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/])/;

/** 相对路径所在的那一层（根是空串，同 list 的 path） */
const folderOfPath = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

export function useFileLinks(
  conversationId: string,
  files: ConversationFiles | undefined,
  views?: PaneViews,
): {
  readonly opener?: FileOpener;
  readonly preview: ReactNode;
  readonly pane: ReactNode;
  /** 右侧工作区展开着、推挤对话栏（不是全屏）时让出的宽度；收起、全屏时为 0 */
  readonly paneWidth: number;
  /** 对话头上的按钮（文件页、收起后的展开按钮） */
  readonly tools: ReactNode;
  /** 打开一个插件界面（在右侧工作区开标签）：回答下方的「打开」、输入框「+」里的插件用；没给 views 时没有 */
  readonly openPlugin?: (target: PluginTarget) => void;
} {
  const offer = useComposerInbox((state) => state.offer);
  const fileOf = useCallback(
    (target: FileTarget): PreviewFile | undefined => {
      if (files === undefined) return undefined;
      const { path } = target;
      const { pdf, save, open, edit, editorChanges, discardEdits, saved, stat, watch } = files;
      return {
        name: fileNameOf(path),
        id: `${conversationId}\n${path}`,
        // 标签头上显示工作文件夹里的完整写法（云端对话是 /workspace/…，同文件页），不显示宿主的内部路径
        location: displayPathOf(conversationId, path),
        read: () => files.read(conversationId, path),
        ...(pdf ? { pdf: () => pdf(conversationId, path) } : {}),
        ...(edit
          ? {
              edit: () => edit(conversationId, path),
              // 编辑器里的「AI 修改」：写成一句点名这个文件、在编辑器里修改哪几块的话交给这段对话的输入框
              aiEdit: ({ selection, instruction, send, ...where }) =>
                offer(conversationId, editRequestText(path, selection, instruction, where), send),
            }
          : {}),
        ...(editorChanges
          ? {
              editorChanges: (listener) =>
                editorChanges(conversationId, (changes) => {
                  const mine = changes.find((change) => change.path === path);
                  if (mine) listener(mine);
                }),
            }
          : {}),
        ...(discardEdits ? { discardEdits: () => discardEdits(conversationId, path) } : {}),
        // 标签开着时跟着文件变：跟它所在的那一层，版本号变了才重新读（工作文件夹外的绝对路径跟不了）
        ...(stat && watch && !ABSOLUTE.test(path)
          ? {
              freshness: {
                version: () => stat(conversationId, path),
                watch: (listener: () => void) => watch(conversationId, folderOfPath(path), listener),
              },
            }
          : {}),
        ...(saved ? { saved: () => saved(conversationId, path) } : {}),
        // 执行环境里的文件可能刚被智能体或用户改过：每次打开重新读
        mutable: true,
        // 来源给不出编辑（云端对话、网页嵌入）的 Office 文件：说清楚为什么只能看、去哪能改
        ...(!edit && isEditableFormat(path)
          ? { readOnlyNote: '这里的文件暂时只能预览，不能编辑。要编辑，可以在桌面端的本机对话里打开。' }
          : {}),
        actions: (
          <FileActions
            open={open && ((how) => open(conversationId, path, how))}
            save={save && (() => save(conversationId, path))}
          />
        ),
      };
    },
    [conversationId, files, offer],
  );
  const browsable = files?.list !== undefined;
  // 文件页（官方）、文件标签的地址按这段对话的来源取数据与工作文件夹；在官方组件的 effect 之前登记好
  useLayoutEffect(
    () => (files === undefined ? undefined : bindWorkspaceFiles(conversationId, files)),
    [conversationId, files],
  );
  const open = useCallback((target: FileTarget) => openFileIn(conversationId, target.path), [conversationId]);
  const opener = useMemo<FileOpener | undefined>(() => {
    if (files === undefined) return undefined;
    const { save, edit, workingCopy } = files;
    return {
      open,
      // 附件只读：能编辑的先要副本（拿不到就是这里没开在线编辑），按副本打开，人和模型改的都是那一份；
      // 原件留着是「用户最初给的样子」，模型这一轮读到的附件原文也一直对得上。
      // 输入框里还没发出去的（给的是 id）只在开着在线编辑时点得开，副本要不到就说一声，没有原件可预览
      openAttachment: (source: AttachmentSource) => {
        const sent = 'path' in source ? source.path : null;
        if (sent !== null && (!edit || !workingCopy || !isEditableFormat(sent))) {
          open({ path: sent });
          return;
        }
        if (!workingCopy) return;
        workingCopy(conversationId, source)
          .then((copy) => {
            const path = copy ?? sent;
            if (path !== null) open({ path });
            else toast.error('这里暂时不能直接编辑这个附件');
          })
          .catch((error: unknown) => toast.error(readableError(error, '没能打开这个附件')));
      },
      read: (path: string) => files.read(conversationId, path),
      ...(save
        ? {
            save: (path: string) => {
              save(conversationId, path).catch((error: unknown) =>
                toast.error(readableError(error, '没能保存这个文件')),
              );
            },
          }
        : {}),
    };
  }, [conversationId, files, open]);
  // 插件界面、扩展的视图：在右侧工作区开标签（同文件）
  const openView = useCallback(
    (target: PluginTarget | ExtensionTarget) =>
      isExtensionTarget(target)
        ? openViewIn(conversationId, target.pane, target.id, target.title)
        : openPluginIn(conversationId, target.plugin, target.ui, views?.view(target)?.name ?? ''),
    [conversationId, views],
  );
  const openerWithPanes = useMemo<FileOpener | undefined>(
    () => (opener ? { ...opener, openPane: openView } : undefined),
    [opener, openView],
  );
  const content = useMemo<PaneContent>(
    () => ({
      fileBody: (path, useTabInfo) => {
        const file = fileOf({ path });
        // 按文件换实例：在目录树上点别的文件就在这个标签里换过去，看法、换行随之复位
        return file ? (
          <FileTab key={file.id} conversationId={conversationId} file={file} useTabInfo={useTabInfo} />
        ) : null;
      },
      pluginBody: (plugin, ui) => {
        const parts = views?.view({ plugin, ui });
        return parts ? (
          <ViewTabBody name={parts.name} content={parts.content} actions={parts.actions} />
        ) : null;
      },
      viewBody: (pane, id, title) => {
        const item = slotItems('chat.pane').find((candidate) => candidate.key === pane);
        if (item === undefined) return null;
        const { Component, Actions } = item;
        return (
          <ViewTabBody
            name={title}
            content={<Component conversationId={conversationId} id={id} />}
            actions={Actions ? <Actions conversationId={conversationId} id={id} /> : undefined}
          />
        );
      },
      pluginTitle: (plugin, ui) => views?.view({ plugin, ui })?.name,
    }),
    [fileOf, views, conversationId],
  );
  const [presentation, setPresentation] = useState<PanePresentation>({ track: 0, fullscreen: false });
  const hasPane = files !== undefined || views !== undefined;
  const pane = hasPane ? (
    <PaneContentProvider value={content}>
      <WorkspacePane conversationId={conversationId} hasFiles={browsable} onPresentation={setPresentation} />
    </PaneContentProvider>
  ) : null;
  const tools = hasPane ? (
    <>
      {browsable ? <FilesButton conversationId={conversationId} /> : null}
      <ExpandPaneButton conversationId={conversationId} />
    </>
  ) : null;
  return {
    opener: openerWithPanes,
    preview: null,
    pane,
    paneWidth: presentation.track,
    tools,
    ...(views ? { openPlugin: openView } : {}),
  };
}
