/**
 * 空间插件：管理员上传的，和成员提交上来、管理员转过来的。上传的传完默认关闭，定档（默认启用、可选）、选给谁用和适用于以后
 * 才对成员生效；转过来的默认启用、给全体成员。云端对话里试装通过才进共享宿主，本机对话装在他的桌面端。
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Plus } from '@openai/apps-sdk-ui/components/Icon';
import { Select } from '@openai/apps-sdk-ui/components/Select';
import {
  deleteWorkspacePlugin,
  updateWorkspacePlugin,
  UPLOAD_MODES,
  uploadWorkspacePlugin,
  type PluginMode,
  type UploadedPlugin,
} from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { Table, type Column } from '../../../ui/Table';
import { toast } from '../../../ui/toastStore';
import { Toolbar } from '../AdminPage';
import { RowActions } from '../common';
import { TieredUsersDialog, type TierLabels, type TieredGrant } from '../grants/TieredUsersDialog';
import { EVERYONE, usersText } from '../grants/users';
import { useAction } from '../useAction';
import { capabilitiesText, targetsText, trialFacts, uiFacts } from './labels';
import { PluginDetail } from './PluginDetail';
import { TrialNote } from './TrialNote';
import { uploadDetailView } from './detailView';
import { uploadsKey } from './queries';
import { UploadDialog } from './UploadDialog';
import { pluginTitle } from '../../plugin-ui/surface';

/** 插件上三档各是什么意思（插件数据的权限规则按它判，方案 3.5.3） */
const PLUGIN_TIERS: TierLabels = { use: '使用', edit: '编辑', owner: '管理（审批）' };
const TIERS_HELP =
  '使用：能用插件、按插件的规则看数据；编辑：能改共享数据；管理：还能审批。高档包含低档。空间所有者和管理员本来就是管理';

/** 给了谁（列表、详情里一句话说清）；没收窄是全体成员 */
const audienceOf = (plugin: UploadedPlugin) =>
  plugin.narrowed ? plugin.grants.map((grant) => grant.subject) : [EVERYONE];

/** 详情里单独给了更高档的对象（编辑、管理各几个） */
function tiersText(plugin: UploadedPlugin): string {
  const count = (action: string) => plugin.grants.filter((grant) => grant.action === action).length;
  const parts = [
    count('edit') > 0 ? `编辑 ${count('edit')} 个对象` : '',
    count('owner') > 0 ? `管理（审批）${count('owner')} 个对象` : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : '没有单独给';
}

/** 给谁用对话框的初始值：没收窄时含「全体成员 使用」（后端列表已补上） */
const grantsOf = (plugin: UploadedPlugin): TieredGrant[] =>
  plugin.grants.length > 0 || plugin.narrowed ? [...plugin.grants] : [{ subject: EVERYONE, action: 'use' }];

export function WorkspacePlugins({
  plugins,
  loading,
  cloudAvailable,
  uiNetwork = true,
}: {
  readonly plugins: readonly UploadedPlugin[];
  readonly loading: boolean;
  /** 部署开没开试装；没开时空间插件只能给本机对话用 */
  readonly cloudAvailable: boolean;
  /** 部署开没开插件界面联网（没开时详情里说声明的地址不生效） */
  readonly uiNetwork?: boolean;
}) {
  const client = useQueryClient();
  const invalidate = [uploadsKey(currentWorkspaceId())];
  const [uploading, setUploading] = useState(false);
  const [sharing, setSharing] = useState<UploadedPlugin>();
  const [viewing, setViewing] = useState<UploadedPlugin>();
  const change = useAction(
    (input: { id: string; mode?: PluginMode; grants?: readonly TieredGrant[] }) =>
      updateWorkspacePlugin(input.id, { mode: input.mode, grants: input.grants }),
    { invalidate, success: '已保存，新开的对话生效', failure: '没能保存，请稍后重试' },
  );
  const remove = useAction((id: string) => deleteWorkspacePlugin(id), {
    invalidate,
    success: '已删除',
    failure: '没能删除，请稍后重试',
  });
  const columns: readonly Column<UploadedPlugin>[] = [
    {
      key: 'name',
      title: '插件',
      render: (p) => (
        <div className="kw-plugin-name">
          <span>
            {pluginTitle(p, p.ui[0]?.title)} <span className="kw-secondary">{p.version}</span>
          </span>
          {p.description ? <span className="kw-secondary">{p.description}</span> : null}
          <TrialNote plugin={p} />
        </div>
      ),
    },
    {
      key: 'capabilities',
      title: '用到的能力',
      width: 220,
      render: (p) => capabilitiesText(p.capabilities),
    },
    { key: 'targets', title: '适用于', width: 130, render: (p) => targetsText(p.targets) },
    { key: 'users', title: '给谁用', width: 110, render: (p) => usersText(audienceOf(p)) },
    {
      key: 'mode',
      title: '启用',
      width: 130,
      render: (p) => (
        <Select
          size="sm"
          aria-label={`${p.name}的启用方式`}
          options={UPLOAD_MODES.map((mode) => ({ ...mode }))}
          value={p.mode}
          onChange={(option) => void change.run({ id: p.id, mode: option.value as PluginMode })}
        />
      ),
    },
    {
      key: 'actions',
      title: '操作',
      width: 190,
      render: (p) => (
        <RowActions
          actions={[
            { key: 'detail', label: '详情', onClick: () => setViewing(p) },
            { key: 'users', label: '给谁用', onClick: () => setSharing(p) },
            {
              key: 'delete',
              label: '删除',
              danger: true,
              confirm: `删除「${pluginTitle(p, p.ui[0]?.title)}」？用着它的成员新开的对话里就没有了`,
              onClick: () => void remove.run(p.id),
            },
          ]}
        />
      ),
    },
  ];
  return (
    <>
      <Toolbar
        left={
          <span className="kw-secondary-text">
            {cloudAvailable
              ? '传完默认关闭，定了启用方式才生效。'
              : '传完默认关闭，定了启用方式才生效。这个部署没有开启插件试装，空间插件只在桌面端的本机对话里生效。'}
          </span>
        }
        right={
          <Button color="primary" onClick={() => setUploading(true)}>
            <Plus />
            上传插件
          </Button>
        }
      />
      <Table<UploadedPlugin>
        rowKey={(p) => p.id}
        columns={columns}
        rows={plugins}
        minWidth={980}
        loading={loading}
        empty="还没有空间插件。把内部做好的插件包传上来，授权给需要的人。"
      />
      {uploading ? (
        <UploadDialog
          title="上传空间插件"
          targets={cloudAvailable ? ['cloud', 'device'] : ['device']}
          onUpload={async (archive, targets) => {
            await uploadWorkspacePlugin(archive, targets);
            await client.invalidateQueries({ queryKey: invalidate[0] });
            toast.success(
              cloudAvailable
                ? '已上传，正在试装。通过并定了启用方式后对成员生效'
                : '已上传。定了启用方式后对成员生效',
            );
          }}
          onClose={() => setUploading(false)}
        />
      ) : null}
      {viewing ? (
        <PluginDetail
          view={uploadDetailView(
            viewing,
            [
              { key: 'source', label: '来源', value: '空间插件（管理员上传）' },
              { key: 'targets', label: '适用于', value: targetsText(viewing.targets) },
              { key: 'users', label: '给谁用', value: usersText(audienceOf(viewing)) },
              { key: 'tiers', label: '编辑、管理', value: tiersText(viewing) },
              {
                key: 'capabilities',
                label: '用到的能力',
                value: capabilitiesText(viewing.capabilities),
              },
              ...trialFacts(viewing, cloudAvailable),
              ...uiFacts(viewing, uiNetwork),
            ],
            true,
          )}
          onClose={() => setViewing(undefined)}
        />
      ) : null}
      {sharing ? (
        <TieredUsersDialog
          title={`「${pluginTitle(sharing, sharing.ui[0]?.title)}」给谁用`}
          initial={grantsOf(sharing)}
          tiers={PLUGIN_TIERS}
          help={TIERS_HELP}
          pending={change.pending}
          onSave={(grants) => change.run({ id: sharing.id, grants })}
          onClose={() => setSharing(undefined)}
        />
      ) : null}
    </>
  );
}
