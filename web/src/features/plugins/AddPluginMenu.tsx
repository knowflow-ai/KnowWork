/**
 * 插件页右上角的「添加」（只在桌面端、空间也许自己装时）：从 npm 安装、安装本机的插件包、创建插件。前两样先交业务服务登记、检查，
 * 好了再让这台电脑装上；从 npm 的要等后台下载完，由插件页看着、好了再装（PluginsPage）。
 */
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { ChevronDown, Plus } from '@openai/apps-sdk-ui/components/Icon';
import { Menu } from '@openai/apps-sdk-ui/components/Menu';
import { addMyNpmPlugin, uploadMyPlugin } from '../../api/plugins';
import type { PluginInstaller } from '../../slots/registry';
import { toast } from '../../ui/toastStore';
import { NpmDialog } from '../admin/plugins/NpmDialog';
import { UploadDialog } from '../admin/plugins/UploadDialog';

export function AddPluginMenu({
  installer,
  npmAvailable,
  onAdded,
}: {
  readonly installer: PluginInstaller;
  readonly npmAvailable: boolean;
  readonly onAdded: () => Promise<unknown>;
}) {
  const navigate = useNavigate();
  const [adding, setAdding] = useState<'npm' | 'file'>();
  const close = () => setAdding(undefined);
  return (
    <>
      <Menu>
        <Menu.Trigger>
          <Button color="primary">
            <Plus />
            添加插件
            <ChevronDown />
          </Button>
        </Menu.Trigger>
        <Menu.Content align="end" minWidth={180}>
          {npmAvailable ? <Menu.Item onSelect={() => setAdding('npm')}>从 npm 安装</Menu.Item> : null}
          <Menu.Item onSelect={() => setAdding('file')}>安装本机的插件包</Menu.Item>
          <Menu.Item onSelect={() => void navigate(installer.create.to, { state: installer.create.state })}>
            创建插件
          </Menu.Item>
        </Menu.Content>
      </Menu>
      {adding === 'npm' ? (
        <NpmDialog
          personal
          onAdd={async (name, version) => {
            await addMyNpmPlugin(name, version);
            await onAdded();
            toast.success('正在下载，好了会自动装到这台电脑上');
          }}
          onClose={close}
        />
      ) : null}
      {adding === 'file' ? (
        <UploadDialog
          title="安装本机的插件包"
          personal
          onUpload={async (archive) => {
            await uploadMyPlugin(archive);
            await onAdded();
            void installer.sync().catch(() => undefined);
            toast.success('已上传，正在装到这台电脑上');
          }}
          onClose={close}
        />
      ) : null}
    </>
  );
}
