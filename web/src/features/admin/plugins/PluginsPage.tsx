/** 插件列表、成员发布审核和安装策略分开。原来的 members 链接继续直达待审核列表。 */
import { useEffect, useRef, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Lock, Warning } from '@openai/apps-sdk-ui/components/Icon';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { pluginPagesKey } from '../../plugin-pages/usePluginPagesSync';
import { builtinKey, myUploadsKey, pendingOf, uploadsKey } from './queries';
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
  // 试装异步完成后，旧的菜单与成员市场缓存可能仍是提交之前的结果。
  const client = useQueryClient();
  const previous = useRef(new Set<string>());
  useEffect(() => {
    const data = uploads.data;
    if (!data) return;
    const checking = new Set(
      data.plugins.filter((p) => p.status === 'checking' || p.update?.status === 'checking').map((p) => p.id),
    );
    if ([...previous.current].some((id) => !checking.has(id))) {
      void client.invalidateQueries({ queryKey: pluginPagesKey() });
      void client.invalidateQueries({ queryKey: myUploadsKey(currentWorkspaceId()) });
    }
    previous.current = checking;
  }, [client, uploads.data]);
  const pending = pendingOf(uploads.data?.memberPlugins);
  const loaded = (children: (data: WorkspaceUploads, builtin: readonly WorkspacePlugin[]) => ReactNode) => {
    if (uploads.isPending || plugins.isPending) return <Skeleton rows={4} />;
    if (uploads.isError || plugins.isError) return <LoadProblem error={uploads.error ?? plugins.error} />;
    return children(uploads.data, plugins.data);
  };
  const items = [
    {
      key: 'plugins',
      label: '插件列表',
      children: loaded((data, builtin) => (
        <SpacePlugins
          builtin={builtin}
          plugins={data.plugins}
          loading={(uploads.isFetching && !polling) || plugins.isFetching}
          cloudAvailable={data.cloudAvailable}
          npmAvailable={data.npmAvailable}
        />
      )),
    },
    ...(['members', 'policy'] as const).map((key) => ({
      key,
      label: key === 'policy' ? '安装策略' : pending > 0 ? `发布审核（${pending} 个待审核）` : '发布审核',
      children: loaded((data) => (
        <MemberPlugins
          key={key}
          review={key === 'members'}
          plugins={data.memberPlugins}
          shared={data.plugins}
          settings={data.settings}
          loading={uploads.isFetching && !polling}
          cloudAvailable={data.cloudAvailable}
        />
      )),
    })),
  ];
  const value = items.find((item) => item.key === params.get('tab'))?.key ?? 'plugins';
  return (
    <AdminPage title="插件管理" description="配置插件、管理成员使用范围和发布方式。">
      <Tabs items={items} value={value} onChange={(tab) => setParams({ tab }, { replace: true })} />
    </AdminPage>
  );
}
