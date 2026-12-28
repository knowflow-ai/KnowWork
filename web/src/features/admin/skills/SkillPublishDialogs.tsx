/**
 * 空间技能的两个对话框，都可能要发布技能包里还没发布的那一版：
 * - 上架：没发布过、或有没发布的修改时顺带发布，不用先发布再上架；
 * - 发布新版本：已经上架的换成新的一版，是不是默认安装、给谁用都不变。
 */
import { useState } from 'react';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { skillTitle, type Skill } from '../../../api/skills';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { Field } from '../../../ui/Field';
import { PublishDialog } from '../../capabilities/PublishDialog';
import { useSkillActions } from './queries';
import { canPublish, defaultVersion } from './skillsModel';

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

/** 版本号一栏。read 交回填的版本（空的自动编号是 undefined）；写得不对时标出来、交回 null */
function useVersion(skill: Skill, help: string) {
  const [version, setVersion] = useState(defaultVersion(skill));
  const [problem, setProblem] = useState<string>();
  const read = (): { readonly version?: string } | null => {
    const value = version.trim();
    const invalid = value && !VERSION.test(value) ? '版本号只能用字母、数字和 . + -' : undefined;
    setProblem(invalid);
    if (invalid) return null;
    return value ? { version: value } : {};
  };
  const field = (
    <Field label="版本号" help={help} error={problem}>
      {(id) => (
        <Input
          id={id}
          placeholder="例如 1.0.0"
          maxLength={64}
          invalid={Boolean(problem)}
          value={version}
          onChange={(event) => setVersion(event.target.value)}
        />
      )}
    </Field>
  );
  return { read, field };
}

interface Props {
  readonly skill: Skill;
  readonly onClose: () => void;
}

export function ShelveSkillDialog({ skill, onClose }: Props) {
  const { publish, shelve } = useSkillActions();
  const releasing = canPublish(skill);
  const { read, field } = useVersion(skill, '留空自动编号');
  const save = async (defaultInstall: boolean) => {
    if (!releasing) return shelve.run({ skill, defaultInstall });
    const input = read();
    return input === null ? false : publish.run({ skill, ...input, defaultInstall });
  };
  return (
    <PublishDialog
      title={skillTitle(skill)}
      pending={publish.pending || shelve.pending}
      onPublish={(mode) => save(mode === 'on')}
      onClose={onClose}
    >
      {releasing ? field : null}
    </PublishDialog>
  );
}

export function ReleaseSkillDialog({ skill, onClose }: Props) {
  const { release } = useSkillActions();
  const { read, field } = useVersion(skill, `现在用的是 ${skill.publishedVersion ?? '-'}，留空自动编号`);
  const submit = async () => {
    const input = read();
    if (input !== null && (await release.run({ skill, ...input }))) onClose();
  };
  return (
    <Dialog
      title={`发布「${skillTitle(skill)}」的新版本`}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="发布" loading={release.pending} onCancel={onClose} />}
    >
      {field}
      <p className="kw-secondary-text">装着它的成员，新开的对话用新版本。是不是默认安装、给谁用都不变。</p>
    </Dialog>
  );
}
