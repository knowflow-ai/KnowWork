/**
 * 通过成员提交的插件并上架到市场，同技能审核的对话框：要不要默认安装每次都当场定、默认不勾；空间里已有同名的是升级，
 * 原来是默认安装的写明不勾会取消。给谁用、分类到「插件」列表里改。
 */
import { useState } from 'react';
import { adoptMemberPlugin, type UploadedPlugin } from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { DefaultInstall } from '../../capabilities/PublishDialog';
import { pluginTitle } from '../../plugins/title';
import { useAction } from '../useAction';
import { pluginPagesKey } from '../../plugin-pages/usePluginPagesSync';
import { hasPage, PAGE_WARNING } from './labels';
import { uploadsKey } from './queries';

export function ApproveDialog({
  plugin,
  current,
  onClose,
}: {
  readonly plugin: UploadedPlugin;
  /** 空间里已有的同名插件；没有就是第一次进空间 */
  readonly current: UploadedPlugin | undefined;
  readonly onClose: () => void;
}) {
  const [preinstalled, setPreinstalled] = useState(false);
  const adopt = useAction((defaultInstall: boolean) => adoptMemberPlugin(plugin.id, defaultInstall), {
    invalidate: [uploadsKey(currentWorkspaceId()), pluginPagesKey()],
    success: '已通过。给谁用、分类到「插件」列表里改',
    failure: '没能通过，请稍后重试',
  });
  const submit = async () => {
    if (await adopt.run(preinstalled)) onClose();
  };
  return (
    <Dialog
      title={`通过并上架「${pluginTitle(plugin)}」`}
      description={
        current
          ? '通过后，空间里的同名插件升级成这一版。给谁用不变。'
          : '通过后上架到市场，空间里的人都能看到。'
      }
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="通过并上架" loading={adopt.pending} onCancel={onClose} />}
    >
      {hasPage(plugin) ? <p className="kw-secondary-text">{PAGE_WARNING}</p> : null}
      <DefaultInstall
        checked={preinstalled}
        onChange={setPreinstalled}
        note={
          current?.mode === 'on' && !preinstalled
            ? '它现在是默认安装。不勾就取消，没有自己装过的成员，新开的对话里就没有它了。'
            : undefined
        }
      />
    </Dialog>
  );
}
