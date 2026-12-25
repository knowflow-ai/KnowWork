/** 改自己的密码：要填原密码；改完当前登录留着，其他浏览器和设备要重新登录。 */
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { changePassword, MAX_PASSWORD_LENGTH, validateNewPassword } from '../../api/auth';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { Field } from '../../ui/Field';
import { rule, useForm, type Rules } from '../../ui/form';
import { useAction } from '../admin/useAction';
import { DEVICES } from './deviceKeys';

interface Values {
  readonly current: string;
  readonly next: string;
  readonly confirm: string;
}

const RULES: Rules<Values> = {
  current: rule.required('请输入原密码'),
  // 长度的提示挂在新密码上，两次不一致的挂在确认上
  next: (value) => validateNewPassword(value, value) ?? undefined,
  confirm: (value, all) => (value === all.next ? undefined : '两次输入的密码不一致'),
};

const FIELDS = [
  { key: 'current', label: '原密码', autoComplete: 'current-password' },
  { key: 'next', label: '新密码', autoComplete: 'new-password' },
  { key: 'confirm', label: '确认新密码', autoComplete: 'new-password' },
] as const;

export function ChangePasswordDialog({ onClose }: { readonly onClose: () => void }) {
  const form = useForm<Values>({ current: '', next: '', confirm: '' }, RULES);
  const action = useAction((v: Values) => changePassword(v.current, v.next), {
    invalidate: [DEVICES],
    success: '密码已修改',
    failure: '没能修改，请稍后重试',
  });
  const submit = async () => {
    const values = form.validate();
    if (values && (await action.run(values))) onClose();
  };
  return (
    <Dialog
      title="修改密码"
      description="改完后，其他浏览器和设备上的登录会退出，需要用新密码重新登录。"
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="保存" loading={action.pending} onCancel={onClose} />}
    >
      {FIELDS.map((field) => (
        <Field key={field.key} label={field.label} error={form.errors[field.key]}>
          {(id) => (
            <Input
              id={id}
              type="password"
              autoComplete={field.autoComplete}
              maxLength={MAX_PASSWORD_LENGTH}
              {...form.text(field.key)}
            />
          )}
        </Field>
      ))}
    </Dialog>
  );
}
