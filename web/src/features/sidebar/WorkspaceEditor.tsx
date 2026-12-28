/**
 * 「编辑工作区」对话框：直接用官方的 EditProjectDialog（名字、文件夹清单、主目录），把扩展给的文件夹动作接上去。
 * 选文件夹官方是一格插槽（workspace.dialogs.directoryFlow），我们填的是弹系统的选文件夹。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/src/client/contract/slots.ts';
import { EditProjectDialog } from '@deepseek-ai/dsh-client-ui-workspace/src/client/EditProjectDialog.tsx';
import { valueHook } from '../../official/store';
import type { SidebarWorkspace, SidebarWorkspacesItem } from '../../slots/registry';
import { sidebarT } from './wording';

type EditProps = Parameters<typeof EditProjectDialog>[0];
interface Resource {
  readonly kind: 'dir';
  readonly path: string;
}

const always = () => true;
const never = () => false;
const pathsOf = (resources: readonly Resource[]) => resources.map((resource) => resource.path);

/** 官方对话框按错误的名字和宿主错误码选话说：清单里有用不了的文件夹、工作区已经不在了 */
function refused(code: string): Error {
  return Object.assign(new Error(code), { name: 'WorkspaceCommandError', rpcError: { code } });
}

/** 弹一次系统的选文件夹；打开期间清单、回调变了不重弹 */
function PickFolder({
  open,
  pick,
  ...callbacks
}: DirectoryFlowOwnerProps & { readonly pick: () => Promise<string | null> }) {
  const latest = useRef(callbacks);
  useEffect(() => {
    latest.current = callbacks;
  });
  const picking = useRef(false);
  useEffect(() => {
    if (!open || picking.current) return;
    picking.current = true;
    pick()
      .then(
        (path) => (path === null ? latest.current.onCancel() : latest.current.onPicked(path)),
        () => latest.current.onError('没能打开选择文件夹的窗口，请重试'),
      )
      .finally(() => {
        picking.current = false;
      });
  }, [open, pick]);
  return null;
}

export function WorkspaceEditor({
  workspaces,
  editing,
  provider,
  onClose,
}: {
  readonly workspaces: readonly SidebarWorkspace[];
  readonly editing: string | null;
  readonly provider: SidebarWorkspacesItem | undefined;
  readonly onClose: () => void;
}) {
  // 每次渲染取到的是新对象，按正在编辑的是哪个记住同一份，官方对话框的检查才不会反复跑
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const folderActions = useMemo(() => provider?.folderActions, [provider, editing]);
  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(new Set());
  const checkFolders = useCallback(
    (resources: readonly Resource[]) => {
      folderActions?.unavailable(pathsOf(resources)).then(
        (paths) => setUnavailable(new Set(paths)),
        () => undefined, // 查不了就不标，保存时宿主还会核对
      );
    },
    [folderActions],
  );
  // 一个工作区一份文件夹清单，编号就用工作区的
  const items = useMemo(
    () => workspaces.map((workspace) => ({ ...workspace, defaultEnvironmentId: workspace.workspaceId })),
    [workspaces],
  );
  const environments = useMemo(
    () =>
      workspaces.map(({ workspaceId, folders }) => ({
        environmentId: workspaceId,
        resources: folders.map((path): Resource => ({ kind: 'dir', path })),
      })),
    [workspaces],
  );
  const saveProject = async (
    { workspaceId }: SidebarWorkspace,
    { title, resources }: { readonly title?: string; readonly resources?: readonly Resource[] },
  ) => {
    // 先存会被拒的文件夹清单：它不行就停在对话框里，名字也还没动
    if (resources !== undefined && folderActions !== undefined) {
      const saved = await folderActions.save(workspaceId, pathsOf(resources));
      if (saved === 'invalid') throw refused('workspace/environment-resources-invalid');
      if (saved === 'gone') throw refused('workspace/environment-not-found');
    }
    if (title !== undefined) await provider?.renameWorkspace?.(workspaceId, title);
  };
  return (
    <EditProjectDialog
      {...({
        useEditProjectRequest: valueHook(editing),
        useWorkspaces: valueHook({ items }),
        useEnvironments: valueHook(environments),
        useUnavailableDirectories: valueHook(unavailable),
        useHostInfo: valueHook({ home: provider?.home }),
        useDirectoryFlow: valueHook(folderActions !== undefined),
        useRemoteAccess: folderActions === undefined ? never : always,
        renderSlot: (_name: string, owner: DirectoryFlowOwnerProps) =>
          folderActions && <PickFolder {...owner} pick={folderActions.pick} />,
        checkFolders,
        settleEditProject: onClose,
        saveProject,
        t: sidebarT,
      } as unknown as EditProps)}
    />
  );
}
