/**
 * 这个空间的插件，一个列表：预置的（随版本提供，不能删）排在前面，后面是管理员从 npm 添加的、上传的（含成员提交上来转过来的）。
 * 添加的传完默认关闭，定档（默认启用、可选）、选给谁用以后才对成员生效；转过来的默认启用、给全体成员。
 * 云端对话里试装通过才进共享宿主，本机对话装在他的桌面端。
 */
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Plus } from '@openai/apps-sdk-ui/components/Icon';
import { Select } from '@openai/apps-sdk-ui/components/Select';
import {
  addNpmPlugin,
  deleteWorkspacePlugin,
  PLUGIN_MODES,
  setPluginMode,
  updateWorkspacePlugin,
  UPLOAD_MODES,
  uploadWorkspacePlugin,
  type PluginMode,
  type UploadedPlugin,
  type WorkspacePlugin,
} from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { Table, type Column } from '../../../ui/Table';
import { toast } from '../../../ui/toastStore';
import { Toolbar } from '../AdminPage';
import { RowActions, type RowAction } from '../common';
import { TieredUsersDialog, type TierLabels, type TieredGrant } from '../grants/TieredUsersDialog';
import { EVERYONE, usersText } from '../grants/users';
import { useAction } from '../useAction';
import { capabilitiesText, placementFacts, targetsText, trialFacts, uiFacts } from './labels';
import { BuiltinDetail, BuiltinUsersDialog } from './BuiltinPluginPanels';
import { NpmDialog } from './NpmDialog';
import { PluginDetail } from './PluginDetail';
import { hasSettings } from './settings';
import { TrialNote } from './TrialNote';
import { builtinAudience, uploadDetailView } from './detailView';
import { builtinKey, MY_PLUGINS, uploadsKey } from './queries';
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

const SOURCE_TEXT = { npm: 'npm', upload: '上传' } as const;
const SOURCE_DETAIL = { npm: '空间插件（管理员从 npm 添加）', upload: '空间插件（管理员上传）' } as const;

/** 列表里的一行：预置的和添加的字段不同，在这里归成一样的 */
interface Entry {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description: string;
  readonly note?: ReactNode;
  readonly source: string;
  readonly capabilities: string;
  readonly targets: string;
  readonly users: string;
  readonly mode: PluginMode;
  readonly modes: typeof PLUGIN_MODES;
  readonly setMode: (mode: PluginMode) => void;
  readonly actions: readonly RowAction[];
}

/** 可选的要成员（包括管理员自己）到插件页打开，不说清会以为开了没生效 */
const OPTIONAL_NOTE = (
  <span className="kw-secondary">
    成员（包括你自己）要在
    <Link className="kw-link" to={MY_PLUGINS}>
      插件页
    </Link>
    里打开，新开的对话才有
  </span>
);

/** 给谁用对话框的初始值：没收窄时含「全体成员 使用」（后端列表已补上） */
const grantsOf = (plugin: UploadedPlugin): TieredGrant[] =>
  plugin.grants.length > 0 || plugin.narrowed ? [...plugin.grants] : [{ subject: EVERYONE, action: 'use' }];

export function SpacePlugins({
  builtin,
  plugins,
  loading,
  cloudAvailable,
  uiNetwork = true,
  npmAvailable = false,
}: {
  readonly builtin: readonly WorkspacePlugin[];
  readonly plugins: readonly UploadedPlugin[];
  readonly loading: boolean;
  /** 部署开没开试装；没开时空间插件只能给本机对话用 */
  readonly cloudAvailable: boolean;
  /** 部署开没开插件界面联网（没开时详情里说声明的地址不生效） */
  readonly uiNetwork?: boolean;
  /** 能不能从 npm 添加 */
  readonly npmAvailable?: boolean;
}) {
  const client = useQueryClient();
  const invalidate = [uploadsKey(currentWorkspaceId())];
  const [uploading, setUploading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [builtinOpen, setBuiltinOpen] = useState<{ key: string; view: 'detail' | 'users' }>();
  const [sharing, setSharing] = useState<UploadedPlugin>();
  const [viewing, setViewing] = useState<UploadedPlugin>();
  const change = useAction(
    (input: { id: string; mode?: PluginMode; grants?: readonly TieredGrant[] }) =>
      updateWorkspacePlugin(input.id, { mode: input.mode, grants: input.grants }),
    { invalidate, success: '已保存，新开的对话生效', failure: '没能保存，请稍后重试' },
  );
  const changeBuiltin = useAction(
    (input: { key: string; mode: PluginMode }) => setPluginMode(input.key, input.mode),
    {
      invalidate: [builtinKey(currentWorkspaceId())],
      success: '已保存，新开的对话生效',
      failure: '没能保存，请稍后重试',
    },
  );
  const remove = useAction((id: string) => deleteWorkspacePlugin(id), {
    invalidate,
    success: '已删除',
    failure: '没能删除，请稍后重试',
  });
  const builtinEntry = (p: WorkspacePlugin): Entry => ({
    id: `builtin:${p.key}`,
    name: p.name,
    description: p.description,
    note: p.mode === 'optional' ? OPTIONAL_NOTE : undefined,
    source: '预置',
    capabilities: '官方能力',
    targets: targetsText(['cloud', 'device']),
    users: usersText(builtinAudience(p)),
    mode: p.mode,
    modes: PLUGIN_MODES,
    setMode: (mode) => void changeBuiltin.run({ key: p.key, mode }),
    actions: [
      { key: 'detail', label: '详情', onClick: () => setBuiltinOpen({ key: p.key, view: 'detail' }) },
      { key: 'users', label: '给谁用', onClick: () => setBuiltinOpen({ key: p.key, view: 'users' }) },
      // 设置在详情里
      ...(hasSettings(p.key)
        ? [
            {
              key: 'config',
              label: '配置',
              onClick: () => setBuiltinOpen({ key: p.key, view: 'detail' as const }),
            },
          ]
        : []),
    ],
  });
  const uploadEntry = (p: UploadedPlugin): Entry => {
    const title = pluginTitle(p, p.ui[0]?.title);
    return {
      id: p.id,
      name: title,
      version: p.version,
      description: p.description,
      note: <TrialNote plugin={p} />,
      source: SOURCE_TEXT[p.source],
      // 还在下载的没检查过，不能写成「没有发现」
      capabilities: p.fetching ? '下载后检查' : capabilitiesText(p.capabilities),
      targets: p.fetching ? '下载后判定' : targetsText(p.targets),
      users: usersText(audienceOf(p)),
      mode: p.mode,
      modes: UPLOAD_MODES,
      setMode: (mode) => void change.run({ id: p.id, mode }),
      actions: [
        { key: 'detail', label: '详情', onClick: () => setViewing(p) },
        { key: 'users', label: '给谁用', onClick: () => setSharing(p) },
        {
          key: 'delete',
          label: '删除',
          danger: true,
          confirm: `删除「${title}」？用着它的成员新开的对话里就没有了`,
          onClick: () => void remove.run(p.id),
        },
      ],
    };
  };
  const columns: readonly Column<Entry>[] = [
    {
      key: 'name',
      title: '插件',
      render: (p) => (
        <div className="kw-plugin-name">
          <span>
            {p.name} {p.version ? <span className="kw-secondary">{p.version}</span> : null}
          </span>
          {p.description ? (
            <span className="kw-secondary kw-plugin-desc" title={p.description}>
              {p.description}
            </span>
          ) : null}
          {p.note}
        </div>
      ),
    },
    { key: 'source', title: '来源', width: 70, render: (p) => p.source },
    { key: 'capabilities', title: '用到的能力', width: 190, render: (p) => p.capabilities },
    { key: 'targets', title: '适用于', width: 130, render: (p) => p.targets },
    { key: 'users', title: '给谁用', width: 100, render: (p) => p.users },
    {
      key: 'mode',
      title: '启用',
      width: 130,
      render: (p) => (
        <Select
          size="sm"
          aria-label={`${p.name}的启用方式`}
          options={p.modes.map((mode) => ({ ...mode }))}
          value={p.mode}
          onChange={(option) => p.setMode(option.value as PluginMode)}
        />
      ),
    },
    { key: 'actions', title: '操作', width: 190, render: (p) => <RowActions actions={p.actions} /> },
  ];
  const opened = builtin.find((p) => p.key === builtinOpen?.key);
  return (
    <>
      <Toolbar
        left={
          <span className="kw-secondary-text">
            {cloudAvailable
              ? '添加的插件默认关闭，定了启用方式才生效。'
              : '添加的插件默认关闭，定了启用方式才生效。这个部署没有开启插件试装，添加的插件只在桌面端的本机对话里生效。'}
          </span>
        }
        right={
          <>
            {npmAvailable ? (
              <Button color="secondary" variant="outline" onClick={() => setAdding(true)}>
                从 npm 添加
              </Button>
            ) : null}
            <Button color="primary" onClick={() => setUploading(true)}>
              <Plus />
              上传插件
            </Button>
          </>
        }
      />
      <Table<Entry>
        rowKey={(p) => p.id}
        columns={columns}
        rows={[...builtin.map(builtinEntry), ...plugins.map(uploadEntry)]}
        minWidth={980}
        loading={loading}
        empty="还没有插件。把内部做好的插件包传上来，授权给需要的人。"
      />
      {opened && builtinOpen?.view === 'detail' ? (
        <BuiltinDetail plugin={opened} onClose={() => setBuiltinOpen(undefined)} />
      ) : null}
      {opened && builtinOpen?.view === 'users' ? (
        <BuiltinUsersDialog plugin={opened} onClose={() => setBuiltinOpen(undefined)} />
      ) : null}
      {adding ? (
        <NpmDialog
          onAdd={async (name, version) => {
            await addNpmPlugin(name, version);
            await client.invalidateQueries({ queryKey: invalidate[0] });
            toast.success('已开始下载，进度在列表里看');
          }}
          onClose={() => setAdding(false)}
        />
      ) : null}
      {uploading ? (
        <UploadDialog
          title="上传空间插件"
          targets={cloudAvailable ? ['cloud', 'device'] : ['device']}
          onUpload={async (archive, targets) => {
            const made = await uploadWorkspacePlugin(archive, targets);
            await client.invalidateQueries({ queryKey: invalidate[0] });
            // 两边都选了、但它不能进共享宿主：只留了本机，当场说清楚（原因在详情里也看得到）
            if (targets.includes('cloud') && made && !made.targets.includes('cloud')) {
              toast.warning(`已上传，只适用于本机对话：${made.cloudBlockers.join('；')}`);
              return;
            }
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
              { key: 'source', label: '来源', value: SOURCE_DETAIL[viewing.source] },
              {
                key: 'targets',
                label: '适用于',
                value: viewing.fetching ? '下载后判定' : targetsText(viewing.targets),
              },
              { key: 'users', label: '给谁用', value: usersText(audienceOf(viewing)) },
              { key: 'tiers', label: '编辑、管理', value: tiersText(viewing) },
              {
                key: 'capabilities',
                label: '用到的能力',
                value: viewing.fetching ? '下载后检查' : capabilitiesText(viewing.capabilities),
              },
              ...placementFacts(viewing),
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
