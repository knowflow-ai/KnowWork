/**
 * 智能体与能力 → 插件，三页：
 * - 预置：随版本提供的插件，管理员给每个定档。关闭：谁都没有；全员启用：给了的人的对话都带上，成员不能关；
 *   可选：给了的人在插件页（主菜单「插件」）里自己决定开不开。给谁用和空间插件同一套（资源授权的 plugin:<键>，只有使用一档）；
 * - 空间插件：管理员上传的插件包，定启用方式、给谁用、适用于（WorkspacePlugins）；
 * - 成员安装的：成员自己装的个人插件，和管控开关、禁用清单（MemberPlugins）。
 * 改完以后新开的对话和下一次恢复的对话生效。网址里的 tab 指定打开哪一页（同技能页；使用端提醒有待处理时直接打开「成员安装的」）。
 */
import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Lock, Warning } from '@openai/apps-sdk-ui/components/Icon';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { SegmentedControl } from '@openai/apps-sdk-ui/components/SegmentedControl';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, readableError } from '../../../api/http';
import {
  listWorkspacePlugins,
  listWorkspaceUploads,
  PLUGIN_MODES,
  setPluginMode,
  updateBuiltinPlugin,
  type PluginMode,
  type WorkspacePlugin,
  type WorkspaceUploads,
} from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { Empty } from '../../../ui/Empty';
import { SettingList, SettingRow } from '../../../ui/SettingRow';
import { Skeleton } from '../../../ui/Skeleton';
import { toast } from '../../../ui/toastStore';
import { Tabs } from '../../../ui/Tabs';
import { AdminPage } from '../AdminPage';
import { TieredUsersDialog, type TieredGrant } from '../grants/TieredUsersDialog';
import { EVERYONE, usersText } from '../grants/users';
import { useAction } from '../useAction';
import { MemberPlugins } from './MemberPlugins';
import { PluginDetail } from './PluginDetail';
import { builtinDetailView } from './detailView';
import { anyChecking, CHECKING_REFRESH_MS } from './labels';
import { builtinKey, pendingOf, uploadsKey } from './queries';
import { WorkspacePlugins } from './WorkspacePlugins';

const keyOf = builtinKey;
/** 预置插件只有使用一档（官方插件不用插件数据，编辑、管理在它上面没有意义） */
const BUILTIN_TIERS = { use: '使用' } as const;

/** 给了谁：没收窄是全体成员 */
const audienceOf = (plugin: WorkspacePlugin) =>
  plugin.narrowed ? plugin.grants.map((grant) => grant.subject) : [EVERYONE];
/** 成员自己开关插件的地方：主菜单的插件页（原来是个人设置的「我的插件」） */
export const MY_PLUGINS = '/plugins';

function PluginRow({ plugin }: { readonly plugin: WorkspacePlugin }) {
  const client = useQueryClient();
  const key = keyOf(currentWorkspaceId());
  const change = useMutation({
    mutationFn: (mode: PluginMode) => setPluginMode(plugin.key, mode),
    onSuccess: (_, mode) => {
      client.setQueryData<readonly WorkspacePlugin[]>(key, (current) =>
        current?.map((item) => (item.key === plugin.key ? { ...item, mode } : item)),
      );
      toast.success('已保存，新开的对话生效');
    },
    onError: (error) => toast.error(readableError(error, '没能保存，请稍后重试')),
  });
  const [viewing, setViewing] = useState(false);
  const [sharing, setSharing] = useState(false);
  const share = useAction((grants: readonly TieredGrant[]) => updateBuiltinPlugin(plugin.key, { grants }), {
    invalidate: [key],
    success: '已保存，新开的对话生效',
    failure: '没能保存，请稍后重试',
  });
  const mode = change.isPending && change.variables ? change.variables : plugin.mode;
  const description =
    mode === 'optional' ? (
      <>
        {plugin.description}。成员（包括你自己）要在
        <Link className="kw-link" to={MY_PLUGINS}>
          插件页
        </Link>
        里打开，新开的对话才有
      </>
    ) : (
      plugin.description
    );
  return (
    <SettingRow title={plugin.name} description={description}>
      <span className="kw-row-actions">
        <Button color="secondary" variant="ghost" size="sm" onClick={() => setViewing(true)}>
          详情
        </Button>
        <Button
          color="secondary"
          variant="ghost"
          size="sm"
          aria-label={`${plugin.name}给谁用`}
          onClick={() => setSharing(true)}
        >
          给谁用：{usersText(audienceOf(plugin))}
        </Button>
        <SegmentedControl
          aria-label={`${plugin.name}的启用方式`}
          size="sm"
          value={mode}
          onChange={(mode) => change.mutate(mode as PluginMode)}
        >
          {PLUGIN_MODES.map((mode) => (
            <SegmentedControl.Option key={mode.value} value={mode.value}>
              {mode.label}
            </SegmentedControl.Option>
          ))}
        </SegmentedControl>
      </span>
      {viewing ? (
        <PluginDetail
          view={builtinDetailView(plugin, [
            {
              key: 'mode',
              label: '启用方式',
              value: PLUGIN_MODES.find((item) => item.value === mode)?.label ?? mode,
            },
            { key: 'users', label: '给谁用', value: usersText(audienceOf(plugin)) },
          ])}
          onClose={() => setViewing(false)}
        />
      ) : null}
      {sharing ? (
        <TieredUsersDialog
          title={`「${plugin.name}」给谁用`}
          initial={plugin.narrowed ? plugin.grants : [{ subject: EVERYONE, action: 'use' }]}
          tiers={BUILTIN_TIERS}
          pending={share.pending}
          onSave={(grants) => share.run(grants)}
          onClose={() => setSharing(false)}
        />
      ) : null}
    </SettingRow>
  );
}

function Builtin() {
  const plugins = useQuery({ queryKey: keyOf(currentWorkspaceId()), queryFn: listWorkspacePlugins });
  if (plugins.isPending) return <Skeleton rows={4} />;
  if (plugins.isError) return <LoadProblem error={plugins.error} />;
  if (plugins.data.length === 0) return <p className="kw-secondary">这一版还没有预置的插件。</p>;
  return (
    <>
      <p className="kw-detail-note">
        随版本提供、我们审过的插件。全员启用的，给了的人每段对话都带上；可选的，给了的人在插件页里自己开关。给谁用默认是全体成员。
      </p>
      <SettingList>
        {plugins.data.map((plugin) => (
          <PluginRow key={plugin.key} plugin={plugin} />
        ))}
      </SettingList>
    </>
  );
}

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
  const uploaded = (children: (data: WorkspaceUploads) => ReactNode) => {
    if (uploads.isPending) return <Skeleton rows={4} />;
    if (uploads.isError) return <LoadProblem error={uploads.error} />;
    return children(uploads.data);
  };
  const items = [
    { key: 'builtin', label: '预置', children: <Builtin /> },
    {
      key: 'workspace',
      label: '空间插件',
      children: uploaded((data) => (
        <WorkspacePlugins
          plugins={data.plugins}
          loading={uploads.isFetching && !polling}
          cloudAvailable={data.cloudAvailable}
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
      children: uploaded((data) => (
        <MemberPlugins
          plugins={data.memberPlugins}
          settings={data.settings}
          loading={uploads.isFetching && !polling}
          uiNetwork={data.uiNetwork}
        />
      )),
    },
  ];
  const value = items.find((item) => item.key === params.get('tab'))?.key ?? 'builtin';
  return (
    <AdminPage
      title="插件"
      description="让这个空间里的智能体多出一些能力：随版本预置的、空间自己上传的、成员自己装的。"
    >
      <Tabs items={items} value={value} onChange={(tab) => setParams({ tab }, { replace: true })} />
    </AdminPage>
  );
}
