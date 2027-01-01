/**
 * 这个空间的插件，一个列表：预置的（随版本提供，不能删）排在前面，后面是管理员从 npm 添加的、上传的（含成员提交上来转过来的）。
 * 添加的传完默认未上架，上架以后成员才看得到；成员提交、审核通过的直接上架、给全体成员。
 * 云端对话里试装通过才进共享宿主，本机对话装在他的桌面端。
 */
import { useState } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Plus } from '@openai/apps-sdk-ui/components/Icon';
import {
  addNpmPlugin,
  deleteWorkspacePlugin,
  retryWorkspacePluginTrial,
  updateBuiltinPlugin,
  updateWorkspacePlugin,
  uploadWorkspacePlugin,
  type PluginMode,
  type UploadedPlugin,
  type WorkspacePlugin,
} from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { toast } from '../../../ui/toastStore';
import { TieredUsersDialog, type TierLabels, type TieredGrant } from '../grants/TieredUsersDialog';
import { EVERYONE, usersText } from '../grants/users';
import { useAction } from '../useAction';
import {
  capabilitiesText,
  canRetryTrial,
  webAvailability,
  pluginPlatforms,
  hasPage,
  PAGE_WARNING,
  pageFacts,
  placementFacts,
  targetsText,
  trialFacts,
} from './labels';
import { BuiltinDetail, BuiltinUsersDialog } from './BuiltinPluginPanels';
import { categoriesOf } from '../../capabilities/CapabilityList';
import { CategoryDialog } from '../../capabilities/CategoryDialog';
import { EntryList, type Entry } from '../../capabilities/EntryList';
import { modeActions, systemActions, type ModeChange } from '../../capabilities/modeActions';
import { PublishDialog } from '../../capabilities/PublishDialog';
import { NpmDialog } from './NpmDialog';
import { PluginDetail } from './PluginDetail';
import { hasSettings } from './settings';
import { TrialNote } from './TrialNote';
import { builtinAudience, uploadDetailView } from './detailView';
import { builtinKey, myBuiltinKey, myUploadsKey, uploadsKey } from './queries';
import { UploadDialog } from './UploadDialog';
import { pluginPagesKey } from '../../plugin-pages/usePluginPagesSync';
import { pluginTitle } from '../../plugins/title';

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

/** 给谁用对话框的初始值：没收窄时含「全体成员 使用」（后端列表已补上） */
const grantsOf = (plugin: UploadedPlugin): TieredGrant[] =>
  plugin.grants.length > 0 || plugin.narrowed ? [...plugin.grants] : [{ subject: EVERYONE, action: 'use' }];

export function SpacePlugins({
  builtin,
  plugins,
  loading,
  cloudAvailable,
  npmAvailable = false,
}: {
  readonly builtin: readonly WorkspacePlugin[];
  readonly plugins: readonly UploadedPlugin[];
  readonly loading: boolean;
  /** 部署开没开试装；没开时空间插件只能给本机对话用 */
  readonly cloudAvailable: boolean;
  /** 能不能从 npm 添加 */
  readonly npmAvailable?: boolean;
}) {
  const client = useQueryClient();
  // 上架、停用、换范围：左栏里插件的页面跟着变
  const invalidate = [uploadsKey(currentWorkspaceId()), pluginPagesKey(), myUploadsKey(currentWorkspaceId())];
  const [uploading, setUploading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [builtinOpen, setBuiltinOpen] = useState<{ key: string; view: 'detail' | 'users' }>();
  const [sharing, setSharing] = useState<UploadedPlugin>();
  const [viewingId, setViewingId] = useState<string>();
  const viewing = plugins.find((plugin) => plugin.id === viewingId);
  const [sorting, setSorting] = useState<UploadedPlugin>();
  /** 正在上架的那个（打开上架对话框） */
  const [publishing, setPublishing] = useState<{
    readonly title: string;
    readonly warning?: string;
    readonly save: (mode: PluginMode) => Promise<boolean>;
  }>();
  const change = useAction(
    ({
      id,
      ...changes
    }: {
      id: string;
      mode?: PluginMode;
      pinned?: boolean;
      category?: string;
      grants?: readonly TieredGrant[];
    }) => updateWorkspacePlugin(id, changes),
    { invalidate, success: '已保存，新开的对话生效', failure: '没能保存，请稍后重试' },
  );
  const changeBuiltin = useAction(
    ({ key, ...changes }: ModeChange & { key: string }) => updateBuiltinPlugin(key, changes),
    {
      invalidate: [builtinKey(currentWorkspaceId()), myBuiltinKey(currentWorkspaceId())],
      success: '已保存，新开的对话生效',
      failure: '没能保存，请稍后重试',
    },
  );
  // 系统级插件管的是整个平台（例如品牌），开关以后哪里都可能变：全部重新取
  const changeSystem = useAction(
    ({ key, mode }: { key: string; mode: PluginMode }) => updateBuiltinPlugin(key, { mode }),
    { invalidate: [[]], success: '已保存，对所有人生效', failure: '没能保存，请稍后重试' },
  );
  const retry = useAction(retryWorkspacePluginTrial, {
    invalidate,
    success: '已提交试装，检查结果会自动更新',
    failure: '没能提交试装，请稍后重试',
  });
  const remove = useAction((id: string) => deleteWorkspacePlugin(id), {
    invalidate,
    success: '已删除',
    failure: '没能删除，请稍后重试',
  });
  // 设置在详情里
  const configAction = (p: WorkspacePlugin) =>
    hasSettings(p.key)
      ? [
          {
            key: 'config',
            label: '配置',
            onClick: () => setBuiltinOpen({ key: p.key, view: 'detail' as const }),
          },
        ]
      : [];
  const systemEntry = (p: WorkspacePlugin): Entry => ({
    id: `builtin:${p.key}`,
    name: p.name,
    packageName: p.key,
    description: p.description,
    source: '预置',
    category: p.category,
    platforms: { web: '—', desktop: '—', system: true },
    users: '所有空间',
    note: p.mode === 'off' ? '已停用' : '已启用',
    mode: p.mode,
    onOpen: () => setBuiltinOpen({ key: p.key, view: 'detail' }),
    main: { key: 'config', label: '配置', onClick: () => setBuiltinOpen({ key: p.key, view: 'detail' }) },
    more: [systemActions(p.name, p.mode, (mode) => void changeSystem.run({ key: p.key, mode }))],
  });
  const builtinEntry = (p: WorkspacePlugin): Entry => {
    const save = (changes: ModeChange) => changeBuiltin.run({ key: p.key, ...changes });
    const { main, more } = modeActions(
      p.name,
      p,
      (changes) => void save(changes),
      () => setPublishing({ title: p.name, save: (mode) => save({ mode }) }),
    );
    return {
      id: `builtin:${p.key}`,
      name: p.name,
      packageName: p.key,
      description: p.description,
      source: '预置',
      category: p.category,
      platforms: {
        web: p.targets.includes('cloud') ? '可用' : '不支持',
        desktop: p.targets.includes('cloud') ? '可用' : '仅本机运行',
      },
      users: usersText(builtinAudience(p)),
      mode: p.mode,
      pinned: p.pinned,
      onOpen: () => setBuiltinOpen({ key: p.key, view: 'detail' }),
      main,
      more: [
        ...more,
        { key: 'users', label: '设置使用范围', onClick: () => setBuiltinOpen({ key: p.key, view: 'users' }) },
        ...configAction(p),
      ],
    };
  };
  const uploadEntry = (p: UploadedPlugin): Entry => {
    const title = pluginTitle(p);
    const addingCloud = !p.targets.includes('cloud');
    // 对齐侧栏菜单设置可列出的已上架页面，避免引导管理员去找尚不可用的入口。
    const canArrange =
      p.mode !== 'off' &&
      p.status === 'ready' &&
      p.hasArchive !== false &&
      (p.trialPassed || p.targets.includes('device')) &&
      p.page?.places.includes('page');
    const save = (changes: ModeChange) => change.run({ id: p.id, ...changes });
    const { main, more } = modeActions(
      title,
      p,
      (changes) => void save(changes),
      () =>
        setPublishing({
          title,
          ...(hasPage(p) && { warning: PAGE_WARNING }),
          save: (mode) => save({ mode }),
        }),
    );
    return {
      id: p.id,
      name: title,
      packageName: p.name,
      version: p.version,
      description: p.description,
      note: (
        <>
          {canArrange ? (
            <Link className="kw-link" to="/admin/sidebar-menu">
              设置侧栏入口
            </Link>
          ) : null}
          {p.update?.retrial && p.update.status === 'checking' ? null : <TrialNote plugin={p} />}
        </>
      ),
      source: SOURCE_TEXT[p.source],
      category: p.category,
      platforms: pluginPlatforms(p, cloudAvailable),
      users: usersText(audienceOf(p)),
      mode: p.mode,
      pinned: p.pinned,
      onOpen: () => setViewingId(p.id),
      main,
      more: [
        ...more,
        { key: 'users', label: '设置使用范围', onClick: () => setSharing(p) },
        ...(canRetryTrial(p, cloudAvailable)
          ? [
              {
                key: 'trial',
                label: addingCloud ? '试装并启用云端' : '重新试装',
                confirm: addingCloud
                  ? `检查「${title}」的网页端兼容性？通过后，已获授权并安装的成员可以在网页端使用，原有桌面端使用不受影响。`
                  : `重新试装「${title}」？服务端将运行当前安装包，通过后按已有上架和授权设置生效。`,
                onClick: () => void retry.run(p),
              },
            ]
          : []),
        { key: 'category', label: '改分类', onClick: () => setSorting(p) },
        {
          key: 'delete',
          label: '删除',
          danger: true,
          confirm: `删除「${title}」？装了它的成员新开的对话里就没有了`,
          onClick: () => void remove.run(p.id),
        },
      ],
    };
  };
  const opened = builtin.find((p) => p.key === builtinOpen?.key);
  return (
    <>
      {cloudAvailable ? null : (
        <p className="kw-secondary-text">
          服务端试装已关闭。新上传的插件无法在网页端使用，请联系部署管理员开启试装。
        </p>
      )}
      <EntryList
        noun="插件"
        empty="还没有插件。把内部做好的插件包传上来，授权给需要的人。"
        entries={[
          ...builtin.filter((p) => p.system).map(systemEntry),
          ...builtin.filter((p) => !p.system).map(builtinEntry),
          ...plugins.map(uploadEntry),
        ]}
        loading={loading}
        actions={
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
            toast.success('已开始下载，进度在列表里看。下好后上架，成员才看得到');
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
              toast.warning(`已上传，仅桌面端可用。${made.cloudBlockers.join('；')}`);
              return;
            }
            if (made?.update?.retrial) {
              toast.success('正在重新试装，当前版本继续可用');
            } else if (made?.trialPassed && !made.update) {
              toast.success('当前安装包已通过试装');
            } else {
              toast.success(
                cloudAvailable
                  ? '已上传，正在试装。通过后，上架了成员才看得到'
                  : '已上传。上架后成员才看得到',
              );
            }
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
              { key: 'web', label: '网页端', value: webAvailability(viewing, cloudAvailable) },
              ...placementFacts(viewing),
              ...trialFacts(viewing, cloudAvailable),
              ...pageFacts(viewing),
            ],
            true,
          )}
          onClose={() => setViewingId(undefined)}
        />
      ) : null}
      {publishing ? (
        <PublishDialog
          title={publishing.title}
          pending={change.pending || changeBuiltin.pending}
          onPublish={publishing.save}
          onClose={() => setPublishing(undefined)}
        >
          {publishing.warning ? <p className="kw-secondary-text">{publishing.warning}</p> : null}
        </PublishDialog>
      ) : null}
      {sorting ? (
        <CategoryDialog
          title={pluginTitle(sorting)}
          initial={sorting.category}
          known={categoriesOf([...builtin, ...plugins])}
          pending={change.pending}
          onSave={(category) => change.run({ id: sorting.id, category })}
          onClose={() => setSorting(undefined)}
        />
      ) : null}
      {sharing ? (
        <TieredUsersDialog
          title={`「${pluginTitle(sharing)}」给谁用`}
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
