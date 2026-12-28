/** 编辑禁用清单：按包名，成员装不上，装着的停用。 */
import { useState } from 'react';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { Field } from '../../../ui/Field';
import { TagInput } from '../../../ui/TagInput';

export function BlockedDialog({
  blocked,
  pending,
  onSave,
  onClose,
}: {
  readonly blocked: readonly string[];
  readonly pending: boolean;
  /** 交回存上了没有 */
  readonly onSave: (blocked: readonly string[]) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const [names, setNames] = useState(blocked);
  const save = async () => {
    if (await onSave(names)) onClose();
  };
  return (
    <Dialog
      title="禁用清单"
      description="清单里的插件，成员自己装不上，已经装着的停用。空间插件不受影响。"
      onClose={onClose}
      onSubmit={() => void save()}
      footer={<DialogActions okText="保存" loading={pending} onCancel={onClose} />}
    >
      <Field label="包名" help="一次填一个，按回车加进去">
        <TagInput
          aria-label="包名"
          value={names.map((value) => ({ value, valid: true }))}
          onChange={(tags) => setNames([...new Set(tags.map((tag) => tag.value.trim()).filter(Boolean))])}
        />
      </Field>
    </Dialog>
  );
}
