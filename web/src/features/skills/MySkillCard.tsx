/**
 * 自己的技能的卡片：灰字写自己的、版本、几天前更新，左下角写停用、提交到空间到了哪一步，没生效的原因单独一块。右下角「使用」，
 * 停用了的是「启用」；「…」里是扩展给的（修改、打开工作台……）、停用、提交给空间或撤回、上传新版本、删除。点名字看详情。
 */
import { useRef, useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import type { Skill } from '../../api/skills';
import { CapabilityCard } from '../../ui/CapabilityCard';
import { confirm } from '../../ui/confirmStore';
import { RelativeTime } from '../../ui/RelativeTime';
import { RowActions, type RowAction } from '../admin/common';
import { ZipPicker, type ZipPickerHandle } from '../admin/skills/ZipPicker';
import { skillMark } from './marks';
import { canSubmit, hasPending, mySkillState, submissionState, versionText } from './model';
import { MySkillDetail } from './MySkillDetail';
import { useMySkillActions } from './queries';
import type { SkillRow } from './rows';
import { SubmitDialog } from './SubmitDialog';
import { UseButton } from './UseButton';

/** 左下角：停用、没生效，提交到空间到了哪一步；启用着、没提交过的不写 */
function statusOf(skill: Skill): string {
  const state = mySkillState(skill);
  const submission = submissionState(skill);
  return [
    state.text === '已启用' ? undefined : state.text,
    skill.enabled && !skill.inactive && skill.published?.userInvocable === false
      ? '智能体按需要自己用'
      : undefined,
    hasPending(skill)
      ? '已提交，等管理员审核'
      : submission
        ? `空间：${submission.text}${submission.note ? `（${submission.note}）` : ''}`
        : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

function useDelete(row: SkillRow, skill: Skill) {
  const { remove } = useMySkillActions();
  return async () => {
    const ok = await confirm({
      title: `删除技能「${row.title}」？`,
      description: hasPending(skill)
        ? '删除后对话里就用不了它，待审的提交也一起撤回。已经进了空间的那份不受影响。此操作不可撤销。'
        : '删除后对话里就用不了它，以前的版本也一并删除。已经进了空间的那份不受影响。此操作不可撤销。',
      okText: '删除',
      danger: true,
    });
    if (ok) await remove.run(skill);
  };
}

export function MySkillCard({
  row,
  skill,
  marks,
  extra,
}: {
  readonly row: SkillRow;
  readonly skill: Skill;
  /** 扩展给的几个字（例如「自动学习」）：有就不再写「自己的」 */
  readonly marks: readonly string[];
  /** 扩展给的动作 */
  readonly extra: readonly RowAction[];
}) {
  const { toggle, withdraw, replace } = useMySkillActions();
  const [viewing, setViewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const picker = useRef<ZipPickerHandle>(null);
  const remove = useDelete(row, skill);
  const facts = [
    ...(marks.length > 0 ? marks : ['自己的']),
    skill.kindLabel,
    versionText(skill.publishedVersion),
  ];
  const more: readonly RowAction[] = [
    ...extra,
    ...(skill.enabled
      ? [{ key: 'disable', label: '停用', onClick: () => void toggle.run({ skill, enabled: false }) }]
      : []),
    ...(hasPending(skill)
      ? [{ key: 'withdraw', label: '撤回提交', onClick: () => void withdraw.run(skill) }]
      : []),
    ...(canSubmit(skill)
      ? [{ key: 'submit', label: '提交给管理员审核', onClick: () => setSubmitting(true) }]
      : []),
    { key: 'replace', label: '上传新版本', onClick: () => picker.current?.open() },
    { key: 'delete', label: '删除', danger: true, onClick: () => void remove() },
  ];
  const primary = () => {
    if (!skill.enabled)
      return (
        <Button
          color="secondary"
          variant="outline"
          size="sm"
          aria-label={`启用「${row.title}」`}
          loading={toggle.pending}
          onClick={() => void toggle.run({ skill, enabled: true })}
        >
          启用
        </Button>
      );
    if (skill.inactive || skill.published?.userInvocable === false) return null;
    return <UseButton row={row} />;
  };
  return (
    <>
      <CapabilityCard
        title={row.title}
        mark={skillMark(skill.name, false).icon}
        meta={
          <>
            {facts.filter(Boolean).join(' · ')}
            {skill.updatedAt ? (
              <>
                {' · '}
                <RelativeTime iso={skill.updatedAt} /> 更新
              </>
            ) : null}
          </>
        }
        description={row.description}
        note={mySkillState(skill).note}
        status={statusOf(skill)}
        onOpen={() => setViewing(true)}
        actions={
          <>
            <RowActions menu actions={more} label={`「${row.title}」的更多操作`} />
            {primary()}
          </>
        }
      />
      <ZipPicker ref={picker} onPick={(file) => void replace.run({ skill, file })} />
      {submitting ? (
        <SubmitDialog skill={skill} title={row.title} onClose={() => setSubmitting(false)} />
      ) : null}
      {viewing ? <MySkillDetail listed={skill} onClose={() => setViewing(false)} /> : null}
    </>
  );
}
