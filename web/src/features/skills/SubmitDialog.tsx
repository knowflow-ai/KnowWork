/** 把自己的技能提交给空间：可以附一句话给审核的管理员 */
import { useState } from 'react';
import { Textarea } from '@openai/apps-sdk-ui/components/Textarea';
import type { Skill } from '../../api/skills';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { Field } from '../../ui/Field';
import { versionText } from './model';
import { useMySkillActions } from './queries';

const MAX_NOTE = 500;

export function SubmitDialog({
  skill,
  title,
  onClose,
}: {
  readonly skill: Skill;
  readonly title: string;
  readonly onClose: () => void;
}) {
  const { submit } = useMySkillActions();
  const [note, setNote] = useState('');
  const version = versionText(skill.publishedVersion);
  const run = async () => {
    if (await submit.run({ skill, note: note.trim() })) onClose();
  };
  return (
    <Dialog
      title={`提交「${title}」给管理员审核`}
      onClose={onClose}
      onSubmit={() => void run()}
      footer={<DialogActions okText="提交" loading={submit.pending} onCancel={onClose} />}
    >
      <p className="kw-secondary-text">
        提交的是当前版本{version ? ` ${version}` : ''}
        。管理员通过后会复制一份上架到市场，空间里的人都能装；你这份照旧留着，可以继续改，改好再提交。
      </p>
      <Field label="给审核人的话" help="可不填，例如适合哪些场景、和已有技能有什么不同。">
        {(id) => (
          <Textarea
            id={id}
            rows={3}
            maxLength={MAX_NOTE}
            placeholder="可不填"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        )}
      </Field>
    </Dialog>
  );
}
