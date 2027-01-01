/** 技能页右上角的「添加技能」（同插件页）：扩展给的（创建技能……，插槽 skills.add）在前，上传技能包在后，上传的只有自己能用 */
import { Fragment, useRef } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { ChevronDown, Plus } from '@openai/apps-sdk-ui/components/Icon';
import { Menu } from '@openai/apps-sdk-ui/components/Menu';
import { slotItems } from '../../slots/registry';
import { ZipPicker, type ZipPickerHandle } from '../admin/skills/ZipPicker';
import { useMySkillActions } from './queries';

export function AddSkillMenu({ onAdded }: { readonly onAdded: () => void }) {
  const { install } = useMySkillActions();
  const picker = useRef<ZipPickerHandle>(null);
  // 登记的个数在启动时就定了，钩子的先后不变
  const extensions = slotItems('skills.add').map((item) => ({ label: item.label, ...item.useAdd() }));
  const upload = async (file: File) => {
    if (await install.run(file)) onAdded();
  };
  return (
    <>
      <Menu>
        <Menu.Trigger>
          <Button color="primary" loading={install.pending}>
            <Plus />
            添加技能
            <ChevronDown />
          </Button>
        </Menu.Trigger>
        <Menu.Content align="end" minWidth={180}>
          {extensions.map((item) => (
            <Menu.Item key={item.label} onSelect={item.onSelect}>
              {item.label}
            </Menu.Item>
          ))}
          <Menu.Item onSelect={() => picker.current?.open()}>上传技能包</Menu.Item>
        </Menu.Content>
      </Menu>
      <ZipPicker ref={picker} onPick={(file) => void upload(file)} />
      {extensions.map((item) => (
        <Fragment key={item.label}>{item.dialog}</Fragment>
      ))}
    </>
  );
}
