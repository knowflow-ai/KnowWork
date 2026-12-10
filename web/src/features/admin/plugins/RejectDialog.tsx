/**
 * 退回成员提交的个人插件：必须写原因，提交人在插件页的卡片上看得到（照技能提交的「不通过」对话框）。
 * 退回不删插件，他自己照样能用，改好了可以再提交。
 */
import { useState } from 'react';
import { Textarea } from '@openai/apps-sdk-ui/components/Textarea';
import { rejectMemberPlugin, type UploadedPlugin } from '../../../api/plugins';
import { currentWorkspaceId } from '../../../stores/workspace';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { Field } from '../../../ui/Field';
import { pluginTitle } from '../../plugin-ui/surface';
import { useAction } from '../useAction';
import { uploadsKey } from './queries';

const MAX_REASON = 500;

export function RejectDialog({
  plugin,
  onClose,
}: {
  readonly plugin: UploadedPlugin;
  readonly onClose: () => void;
}) {
  const reject = useAction((reason: string) => rejectMemberPlugin(plugin.id, reason), {
    invalidate: [uploadsKey(currentWorkspaceId())],
    success: '已退回，提交人在插件页能看到原因',
    failure: '没能退回，请稍后重试',
  });
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string>();
  const submit = async () => {
    const value = reason.trim();
    setProblem(value ? undefined : '请写退回的原因');
    if (!value) return;
    if (await reject.run(value)) onClose();
  };
  return (
    <Dialog
      title={`退回「${pluginTitle(plugin, plugin.ui[0]?.title)}」`}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="退回" loading={reject.pending} onCancel={onClose} />}
    >
      <Field
        label="原因"
        help="提交人在插件页能看到，写清楚哪里要改。插件仍留给他自己用，改好了可以再提交。"
        error={problem}
      >
        {(id) => (
          <Textarea
            id={id}
            rows={4}
            maxLength={MAX_REASON}
            placeholder="例如：和空间里的「报销预审」重复，建议合并后再提交"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        )}
      </Field>
    </Dialog>
  );
}
