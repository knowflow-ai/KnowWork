/**
 * 右侧工作区里一个文件标签：头部与正文那一行照官方文件预览（dsh-client-ui-sidebar-documentpreview 0.2.3-alpha.4 的
 * PreviewFrame、TextPreview），正文仍是我们的阅读器（preview/FilePreview：PDF、Word、表格、网页、Markdown、文本、图片，
 * 能编辑的 Office 进编辑器）。
 * 头部从左到右，同官方的顺序：
 * - 路径（官方 PathLabel：上级灰、文件名加粗，太长从左边渐隐；右键是官方文件菜单，fileMenus.ts 登记的那些）；
 * - 打开方式（一个文件有几种看法时：Markdown、HTML 还能看「代码」，preview/views.ts）；
 * - 自动换行（看原文时；默认开，同官方）；
 * - 重新读取文件（绑到官方标签的刷新命令，编辑器里不给：编辑器自己管内容）；
 * - 文件操作（打开、下载，来源给的）；
 * - 目录树开关（官方 NavigatorToggle），目录树在正文右边（FilesPage.tsx 的 NavigatorToggleFor、NavigatorBeside）。
 * 文件变了自动重新读、文件不在了在头部上方说一句（官方文件预览的做法，useFreshness.ts）。
 * 看法、换行只记在这个标签里，换成别的文件（在目录树上点）就复位。
 */
import { useCallback, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import {
  IconNowrapFillRegular,
  IconRefreshOutlineRegular,
  IconWrapFillRegular,
  Menu,
  PathLabel,
  Tooltip,
} from '../../official/primitives';
import { useContextMenu } from '../../official/contextMenu';
import { cx } from '../../ui/cx';
import { opensInEditor, PreviewContent, type PreviewFile } from '../preview/FilePreview';
import { EDGE_TO_EDGE, kindOf, previewKeyOf, useHeaderActions } from '../preview/previewFile';
import { previewViewsOf, type PreviewView } from '../preview/views';
import { NavigatorBeside, NavigatorToggleFor } from './FilesPage';
import { pathOfAddress } from './pane';
import { useFreshness } from './useFreshness';

// 官方文件预览的文案（documentpreview 的中文词典：openWith、wrap.*、reload）
const T = {
  openWith: '打开方式',
  wrapAria: '自动换行',
  wrapEnable: '自动换行',
  wrapDisable: '取消换行',
  reload: '重新读取文件',
  gone: '文件不存在，可能已被移动或删除',
  reloadNow: '重新载入',
} as const;

export function FileTab({
  conversationId,
  file,
  useTabInfo,
}: {
  readonly conversationId: string;
  readonly file: PreviewFile;
  readonly useTabInfo: UseSidebarRightTabInfo;
}) {
  const { tab, panel } = useTabInfo();
  const address = (tab.navigation as { readonly address?: string }).address;
  // 路径照官方显示这段对话里的绝对路径（云端是容器里的 /workspace/…）；拿不到地址时用来源给的位置
  const path = (address === undefined ? undefined : pathOfAddress(address)) ?? file.location ?? file.name;
  const kind = kindOf(file);
  const editing = opensInEditor(file);
  const views = editing ? [] : previewViewsOf(kind);
  const [viewId, setViewId] = useState<PreviewView['id']>();
  const view = views.find((candidate) => candidate.id === viewId) ?? views[0];
  const source = view?.id === 'source';
  const [wrap, setWrap] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const queryClient = useQueryClient();
  const fileId = file.id;
  const [actions, setGoneId] = useHeaderActions(file);
  // 正文自己读失败了（文件不在了）会在正文里说，头部上方不再重复说（同官方：没读到内容时只有正文那一句）
  const [bodyGone, setBodyGone] = useState(false);
  // 重新读：先当文件还在（收起的文件操作放回来），读不到正文会再报一次
  const reload = useCallback(() => {
    setBodyGone(false);
    setGoneId(undefined);
    void queryClient.invalidateQueries({ queryKey: previewKeyOf(fileId) });
  }, [queryClient, fileId, setGoneId]);
  useEffect(
    () => (editing ? undefined : tab.actions.bindCommands({ refresh: reload })),
    [editing, tab.actions, reload],
  );
  const gone = useFreshness(file, reload, !editing) && !bodyGone;
  const onGone = useCallback(
    (id: string) => {
      setGoneId(id);
      setBodyGone(true);
    },
    [setGoneId],
  );
  const { getTriggerProps } = useContextMenu();
  const padded = !editing && (source || !EDGE_TO_EDGE.includes(kind));
  return (
    <section className="kw-file-tab" aria-label={file.name}>
      {gone ? (
        <p className="kw-file-tab-notice" role="status">
          <span>{T.gone}</span>
          <button type="button" className="kw-file-tab-notice-action" onClick={reload}>
            {T.reloadNow}
          </button>
        </p>
      ) : null}
      <header className="kw-file-tab-head">
        <PathLabel
          path={path}
          className="kw-file-tab-path"
          {...getTriggerProps({
            kind: 'file',
            value: { sessionId: conversationId, path, paneId: panel.id },
          } as never)}
        />
        {views.length > 1 && view !== undefined ? (
          <Menu
            open={menuOpen}
            anchor={
              <button
                type="button"
                className="kw-file-tab-tool kw-file-tab-viewer"
                aria-label={T.openWith}
                title={view.title}
                onClick={() => setMenuOpen((open) => !open)}
              >
                {view.title}
              </button>
            }
            items={views.map((candidate) => ({ id: candidate.id, label: candidate.title }))}
            selectedId={view.id}
            onSelect={(id) => {
              setViewId(id as PreviewView['id']);
              setMenuOpen(false);
            }}
            onClose={() => setMenuOpen(false)}
            align="end"
            portal
            dense
          />
        ) : null}
        {source ? (
          <Tooltip label={wrap ? T.wrapDisable : T.wrapEnable} side="bottom" delayMs={500}>
            <button
              type="button"
              className="kw-file-tab-tool"
              aria-pressed={wrap}
              aria-label={T.wrapAria}
              onClick={() => setWrap((on) => !on)}
            >
              {wrap ? <IconNowrapFillRegular /> : <IconWrapFillRegular />}
            </button>
          </Tooltip>
        ) : null}
        {editing ? null : (
          <Tooltip label={T.reload} side="bottom" delayMs={500}>
            <button type="button" className="kw-file-tab-tool" aria-label={T.reload} onClick={reload}>
              <IconRefreshOutlineRegular />
            </button>
          </Tooltip>
        )}
        {actions ? <span className="kw-file-tab-actions">{actions}</span> : null}
        <NavigatorToggleFor conversationId={conversationId} useTabInfo={useTabInfo} />
      </header>
      <div className="kw-file-tab-content">
        <div className={cx('kw-file-tab-body', padded && 'is-padded')}>
          <PreviewContent file={file} scripted={false} onGone={onGone} source={source} wrap={wrap} />
        </div>
        <NavigatorBeside conversationId={conversationId} useTabInfo={useTabInfo} />
      </div>
    </section>
  );
}
