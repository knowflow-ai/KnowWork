/** 预置插件在插件列表里打开的两样：详情抽屉（带它自己的设置）、「给谁用」对话框（只有使用一档） */
import { modeLabel, updateBuiltinPlugin, type WorkspacePlugin } from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { TieredUsersDialog, type TieredGrant } from '../grants/TieredUsersDialog';
import { EVERYONE, usersText } from '../grants/users';
import { useAction } from '../useAction';
import { builtinAudience, builtinDetailView } from './detailView';
import { PluginDetail } from './PluginDetail';
import { PluginSettings } from './PluginSettings';
import { builtinKey } from './queries';

/** 预置插件只有使用一档（官方插件不用插件数据，编辑、管理在它上面没有意义） */
const BUILTIN_TIERS = { use: '使用' } as const;

export function BuiltinDetail({
  plugin,
  onClose,
}: {
  readonly plugin: WorkspacePlugin;
  readonly onClose: () => void;
}) {
  return (
    <PluginDetail
      view={builtinDetailView(
        plugin,
        plugin.system
          ? [
              { key: 'mode', label: '状态', value: plugin.mode === 'off' ? '已停用' : '已启用' },
              { key: 'scope', label: '范围', value: '整套部署一份，不分空间；只有系统管理员能管理' },
            ]
          : [
              { key: 'mode', label: '状态', value: modeLabel(plugin.mode) },
              { key: 'users', label: '给谁用', value: usersText(builtinAudience(plugin)) },
            ],
      )}
      settings={<PluginSettings pluginKey={plugin.key} />}
      onClose={onClose}
    />
  );
}

export function BuiltinUsersDialog({
  plugin,
  onClose,
}: {
  readonly plugin: WorkspacePlugin;
  readonly onClose: () => void;
}) {
  const share = useAction((grants: readonly TieredGrant[]) => updateBuiltinPlugin(plugin.key, { grants }), {
    invalidate: [builtinKey(currentWorkspaceId())],
    success: '已保存，新开的对话生效',
    failure: '没能保存，请稍后重试',
  });
  return (
    <TieredUsersDialog
      title={`「${plugin.name}」给谁用`}
      initial={plugin.narrowed ? plugin.grants : [{ subject: EVERYONE, action: 'use' }]}
      tiers={BUILTIN_TIERS}
      pending={share.pending}
      onSave={(grants) => share.run(grants)}
      onClose={onClose}
    />
  );
}
