/** 重置别人的密码（系统管理员）：先说清后果，确认后显示新密码，只显示这一次。 */
import { useState } from 'react';
import { resetUserPassword } from '../../../api/identity';
import { readableError } from '../../../api/http';
import { memberLabel, type Member } from '../../../api/workspace';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { SecretText } from '../../../ui/SecretText';
import { toast } from '../../../ui/toastStore';

export function ResetPasswordDialog({
  member,
  onClose,
}: {
  readonly member: Member;
  readonly onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState<string | null>(null);
  if (password) {
    return (
      <Dialog
        title={`「${memberLabel(member)}」的新密码`}
        description="把它发给本人，关闭后无法再次查看。登录后可以在「个人设置 → 账号」里改成自己的密码。"
        onClose={onClose}
        closeOnOutside={false}
        footer={<DialogActions okText="完成" onOk={onClose} />}
      >
        <SecretText value={password} />
      </Dialog>
    );
  }
  const submit = async () => {
    setBusy(true);
    try {
      setPassword(await resetUserPassword(member.userId));
    } catch (error) {
      toast.error(readableError(error, '没能重置，请稍后重试'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`重置「${memberLabel(member)}」的密码`}
      description="会生成一个新密码。原密码立即失效，这个人在浏览器和设备上的登录都会退出。"
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="重置密码" loading={busy} onCancel={onClose} />}
    />
  );
}
