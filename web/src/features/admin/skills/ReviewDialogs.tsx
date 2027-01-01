/**
 * 审核技能提交的两个对话框。
 * - 通过并上架：第一次进空间时一并选「给谁用」（默认全体成员），以后的版本沿用原来的；要不要默认安装每次都当场定、默认不勾，
 *   原来是默认安装的写明不勾会取消。
 * - 退回：必须写原因，作者在「技能 → 我的技能」里能看到。
 */
import { useState } from 'react';
import { Textarea } from '@openai/apps-sdk-ui/components/Textarea';
import { submissionTitle, type SubmissionDetail } from '../../../api/skills';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { Field } from '../../../ui/Field';
import { DefaultInstall } from '../../capabilities/PublishDialog';
import { EVERYONE } from '../grants/users';
import { UsersSelect } from '../grants/UsersSelect';
import { useSubmissionActions } from './queries';

const MAX_REASON = 500;

export function ApproveDialog({
  detail,
  onDone,
}: {
  readonly detail: SubmissionDetail;
  readonly onDone: (ok: boolean) => void;
}) {
  const { approve } = useSubmissionActions();
  const first = detail.target === null;
  const [grantTo, setGrantTo] = useState<string[]>([EVERYONE]);
  const [preinstalled, setPreinstalled] = useState(false);
  const submit = async () => {
    const ok = await approve.run({
      id: detail.submission.id,
      grantTo: first ? grantTo : null,
      defaultInstall: preinstalled,
    });
    if (ok) onDone(true);
  };
  return (
    <Dialog
      title={`通过并上架「${submissionTitle(detail.submission)}」`}
      description={
        first
          ? '通过后上架到市场，「给谁用」范围里的成员能看到。'
          : '通过后就是空间里这个技能的新版本，装着它的成员新开的对话用新版本。给谁用不变。'
      }
      onClose={() => onDone(false)}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="通过并上架" loading={approve.pending} onCancel={() => onDone(false)} />}
    >
      {first ? <UsersSelect value={grantTo} onChange={setGrantTo} /> : null}
      <DefaultInstall
        checked={preinstalled}
        onChange={setPreinstalled}
        note={
          detail.target?.defaultInstall && !preinstalled
            ? '它现在是默认安装。不勾就取消，没有自己装过的成员，新开的对话里就没有它了。'
            : undefined
        }
      />
    </Dialog>
  );
}

export function RejectDialog({
  detail,
  onDone,
}: {
  readonly detail: SubmissionDetail;
  readonly onDone: (ok: boolean) => void;
}) {
  const { reject } = useSubmissionActions();
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string>();
  const submit = async () => {
    const value = reason.trim();
    setProblem(value ? undefined : '请写退回的原因');
    if (!value) return;
    if (await reject.run({ id: detail.submission.id, reason: value })) onDone(true);
  };
  return (
    <Dialog
      title={`退回「${submissionTitle(detail.submission)}」`}
      onClose={() => onDone(false)}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="退回" loading={reject.pending} onCancel={() => onDone(false)} />}
    >
      <Field label="原因" help="作者在「技能 → 我的技能」里能看到，写清楚哪里要改。" error={problem}>
        {(id) => (
          <Textarea
            id={id}
            rows={4}
            maxLength={MAX_REASON}
            placeholder="例如：和已有的「合同初审」重复，建议合并后再提交"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        )}
      </Field>
    </Dialog>
  );
}
