/** 上架一个插件或技能：当场决定成员是自己去市场里装，还是一开始就替他们装好（默认安装）。以后在行尾「…」里还能改。 */
import { useState, type ReactNode } from 'react';
import { Checkbox } from '@openai/apps-sdk-ui/components/Checkbox';
import { Dialog, DialogActions } from '../../ui/Dialog';
import type { Mode } from './modeActions';

/** 上架时的「默认安装」勾选：上架、审核通过共用 */
export function DefaultInstall({
  checked,
  onChange,
  note,
}: {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  /** 勾选下面再提醒一句 */
  readonly note?: string;
}) {
  return (
    <Checkbox
      checked={checked}
      onCheckedChange={(on) => onChange(on === true)}
      label={
        <span className="kw-plugin-upload-target">
          <span>默认安装</span>
          <span className="kw-secondary">替成员装好，不想用的可以自己卸</span>
          {note ? <span className="kw-secondary">{note}</span> : null}
        </span>
      }
    />
  );
}

export function PublishDialog({
  title,
  pending,
  onPublish,
  onClose,
  children,
}: {
  readonly title: string;
  readonly pending: boolean;
  /** 交回存上了没有 */
  readonly onPublish: (mode: Exclude<Mode, 'off'>) => Promise<boolean>;
  readonly onClose: () => void;
  /** 上架时还要填的（例如技能的版本号），排在默认安装前面 */
  readonly children?: ReactNode;
}) {
  const [preinstalled, setPreinstalled] = useState(false);
  const publish = async () => {
    if (await onPublish(preinstalled ? 'on' : 'optional')) onClose();
  };
  return (
    <Dialog
      title={`上架「${title}」`}
      description="上架后，「给谁用」范围里的成员能在市场里看到它，自己决定装不装。"
      onClose={onClose}
      onSubmit={() => void publish()}
      footer={<DialogActions okText="上架" loading={pending} onCancel={onClose} />}
    >
      {children}
      <DefaultInstall checked={preinstalled} onChange={setPreinstalled} />
    </Dialog>
  );
}
