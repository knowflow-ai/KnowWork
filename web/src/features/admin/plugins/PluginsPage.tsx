/**
 * 智能体与能力 → 插件，两页：
 * - 插件：这个空间有的都在一个列表里，来源是其中一列：预置（随版本提供）、npm、上传。管理员给每个定启用方式、给谁用
 *   （SpacePlugins）。关闭：谁都没有；启用：给了的人的对话都带上，成员不能关；可选：给了的人在插件页（主菜单「插件」）里自己开关；
 * - 成员安装的：成员自己装的个人插件，和管控开关、禁用清单（MemberPlugins）。
 * 改完以后新开的对话和下一次恢复的对话生效。网址里的 tab 指定打开哪一页（同技能页；使用端提醒有待处理时直接打开「成员安装的」）。
 */
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Lock, Warning } from '@openai/apps-sdk-ui/components/Icon';
import { useQuery } from '@tanstack/react-query';
import { ApiError, readableError } from '../../../api/http';
import {
  listWorkspacePlugins,
  listWorkspaceUploads,
  type WorkspacePlugin,
  type WorkspaceUploads,
} from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { Empty } from '../../../ui/Empty';
import { Skeleton } from '../../../ui/Skeleton';
import { Tabs } from '../../../ui/Tabs';
import { AdminPage } from '../AdminPage';
import { MemberPlugins } from './MemberPlugins';
import { anyChecking, CHECKING_REFRESH_MS } from './labels';
import { builtinKey, pendingOf, uploadsKey } from './queries';
import { SpacePlugins } from './SpacePlugins';

function LoadProblem({ error }: { readonly error: unknown }) {
  return error instanceof ApiError && error.status === 403 ? (
    <Empty area icon={<Lock />} title="没有权限" description="只有空间所有者和管理员能管理插件" />
  ) : (
    <Empty
      area
      icon={<Warning />}
      title="插件没有加载出来"
      description={readableError(error, '请稍后刷新重试')}
    />
  );
}

export default function PluginsPage() {
  const [params, setParams] = useSearchParams();
  const plugins = useQuery({ queryKey: builtinKey(currentWorkspaceId()), queryFn: listWorkspacePlugins });
  const uploads = useQuery({
    queryKey: uploadsKey(currentWorkspaceId()),
    queryFn: listWorkspaceUploads,
    // 有插件在试装：隔一会儿刷新，直到出结果
    refetchInterval: (query) =>
      anyChecking(query.state.data?.plugins) || anyChecking(query.state.data?.memberPlugins)
        ? CHECKING_REFRESH_MS
        : false,
  });
  // 等试装结果的定时刷新不显示表格的加载状态，不然每两秒闪一下
  const polling = anyChecking(uploads.data?.plugins) || anyChecking(uploads.data?.memberPlugins);
  const members = uploads.data?.memberPlugins ?? [];
  const pending = pendingOf(members);
  const loaded = (children: (data: WorkspaceUploads, builtin: readonly WorkspacePlugin[]) => ReactNode) => {
    if (uploads.isPending || plugins.isPending) return <Skeleton rows={4} />;
    if (uploads.isError || plugins.isError) return <LoadProblem error={uploads.error ?? plugins.error} />;
    return children(uploads.data, plugins.data);
  };
  const items = [
    {
      key: 'plugins',
      label: '插件',
      children: loaded((data, builtin) => (
        <SpacePlugins
          builtin={builtin}
          plugins={data.plugins}
          loading={(uploads.isFetching && !polling) || plugins.isFetching}
          cloudAvailable={data.cloudAvailable}
          npmAvailable={data.npmAvailable}
          uiNetwork={data.uiNetwork}
        />
      )),
    },
    {
      key: 'members',
      label:
        pending > 0
          ? `成员安装的（${pending} 个待处理）`
          : members.length > 0
            ? `成员安装的（${members.length}）`
            : '成员安装的',
      children: loaded((data) => (
        <MemberPlugins
          plugins={data.memberPlugins}
          settings={data.settings}
          loading={uploads.isFetching && !polling}
          uiNetwork={data.uiNetwork}
        />
      )),
    },
  ];
  const value = items.find((item) => item.key === params.get('tab'))?.key ?? 'plugins';
  return (
    <AdminPage
      title="插件"
      description="让这个空间里的智能体多出一些能力：随版本预置的、管理员从 npm 添加或上传的、成员自己装的。"
    >
      <Tabs items={items} value={value} onChange={(tab) => setParams({ tab }, { replace: true })} />
    </AdminPage>
  );
}
