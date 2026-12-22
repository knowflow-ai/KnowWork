/**
 * 「我的技能」：自己上传的个人技能，只有自己能用，上传即生效。卡片（插件页同一套 ui/CapabilityCard）：
 * 右上角启用开关，名字点开详情；底部写对话里有没有生效、提交到空间到了哪一步；没生效的原因单独一块。
 * 好用的可以提交到空间，空间管理员审核通过后复制成空间技能。上沿和卡片上留了扩展的位置（插槽 skills.actions、
 * skills.item.actions，例如扩展的「创建技能」「修改」：进创造模式让智能体当面写）。扩展还能给列表分出一组（skills.mine.group，
 * 例如系统替本人学来的技能：列表分成两段，自己的在前、那一组在后，卡片灰字前面加几个字）。分段而不是筛选：放在一张网格里
 * 只靠标记区分，一眼看不出哪些是谁的（2026-12-21 用户看页面指出）。
 */
import { Fragment, useMemo, useRef, useState } from 'react';
import { Bolt, FileUpload } from '@openai/apps-sdk-ui/components/Icon';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Switch } from '@openai/apps-sdk-ui/components/Switch';
import { skillKind, skillTitle, type Skill } from '../../api/skills';
import { readableError } from '../../api/http';
import { RelativeTime } from '../../ui/RelativeTime';
import { slotItems } from '../../slots/registry';
import { CapabilityCard, CapabilityGrid, CapabilitySection } from '../../ui/CapabilityCard';
import { Empty } from '../../ui/Empty';
import { SearchInput } from '../../ui/SearchInput';
import { Skeleton } from '../../ui/Skeleton';
import { Toolbar } from '../admin/AdminPage';
import { ZipPicker, type ZipPickerHandle } from '../admin/skills/ZipPicker';
import { filterByKeyword, mySkillState, submissionState, versionText } from './model';
import { MySkillActions } from './MySkillActions';
import { MySkillDetail } from './MySkillDetail';
import { useMySkillActions, useMySkills } from './queries';

/** 扩展分出的那一组（只认第一个登记的）。钩子个数在启动时就定了，每次渲染都全调一遍 */
function useMineGroup() {
  const groups = slotItems('skills.mine.group').map((item) => item.useGroup());
  return groups[0];
}

function SkillCard({
  skill,
  marks,
  onDetail,
}: {
  readonly skill: Skill;
  readonly marks: readonly string[];
  readonly onDetail: () => void;
}) {
  const { toggle } = useMySkillActions();
  const state = mySkillState(skill);
  const submission = submissionState(skill);
  const version = versionText(skill.publishedVersion);
  // 元信息：扩展给的几个字（例如「自动学习」）· 类型 · 版本 · 几天前更新（相对时间，悬停看完整时间），同一行灰字
  const meta =
    marks.length > 0 || skill.kindLabel || version || skill.updatedAt ? (
      <>
        {marks.length > 0
          ? `${marks.join(' · ')}${skill.kindLabel || version || skill.updatedAt ? ' · ' : ''}`
          : null}
        {skill.kindLabel ? `${skill.kindLabel}${version || skill.updatedAt ? ' · ' : ''}` : null}
        {version}
        {version && skill.updatedAt ? ' · ' : null}
        {skill.updatedAt ? (
          <>
            <RelativeTime iso={skill.updatedAt} /> 更新
          </>
        ) : null}
      </>
    ) : undefined;
  return (
    <CapabilityCard
      title={skillTitle(skill)}
      mark={<Bolt />}
      meta={meta}
      description={skill.description}
      corner={
        <Switch
          aria-label={`${skill.enabled ? '停用' : '启用'}「${skillTitle(skill)}」`}
          checked={skill.enabled}
          disabled={toggle.pending}
          onCheckedChange={(enabled) => void toggle.run({ skill, enabled })}
        />
      }
      note={state.note}
      status={[
        state.text,
        submission ? `空间：${submission.text}${submission.note ? `（${submission.note}）` : ''}` : undefined,
      ]
        .filter(Boolean)
        .join(' · ')}
      onOpen={onDetail}
      actions={
        <>
          {slotItems('skills.item.actions').map(({ Component }, index) => (
            <Component key={index} skill={{ id: skill.id, name: skill.name, kind: skillKind(skill) }} />
          ))}
          <MySkillActions skill={skill} />
        </>
      }
    />
  );
}

export function MySkillsTab() {
  const [keyword, setKeyword] = useState('');
  const [detailId, setDetailId] = useState<string | undefined>();
  const skills = useMySkills();
  const group = useMineGroup();
  const { install } = useMySkillActions();
  const picker = useRef<ZipPickerHandle>(null);
  const rows = useMemo(() => filterByKeyword(skills.data ?? [], keyword), [skills.data, keyword]);
  const extensions = slotItems('skills.actions');
  const grid = (list: readonly Skill[]) => (
    <CapabilityGrid>
      {list.map((skill) => (
        <SkillCard
          key={skill.id}
          skill={skill}
          marks={group?.marks?.(skill.id) ?? []}
          onDetail={() => setDetailId(skill.id)}
        />
      ))}
    </CapabilityGrid>
  );
  const grouped = group ? rows.filter((skill) => group.ids.has(skill.id)) : [];
  const rest = group ? rows.filter((skill) => !group.ids.has(skill.id)) : rows;
  return (
    <>
      <Toolbar
        left={<SearchInput placeholder="搜索技能名称或说明" value={keyword} onChange={setKeyword} />}
        right={
          <>
            {/* 有扩展的按钮（例如「创建技能」）时它是主按钮，上传退成次要的（同插件页） */}
            <Button
              color={extensions.length > 0 ? 'secondary' : 'primary'}
              variant={extensions.length > 0 ? 'outline' : 'solid'}
              loading={install.pending}
              onClick={() => picker.current?.open()}
            >
              <FileUpload />
              上传技能包
            </Button>
            <ZipPicker ref={picker} onPick={(file) => void install.run(file)} />
            {extensions.map((item, index) => (
              <Fragment key={index}>{item.children}</Fragment>
            ))}
          </>
        }
      />
      {skills.isPending ? (
        <Skeleton rows={6} />
      ) : skills.isError ? (
        <p className="kw-secondary-text">{readableError(skills.error, '技能列表没有加载出来')}</p>
      ) : rows.length === 0 ? (
        <Empty
          className="kw-cap-empty"
          title={keyword ? '没有找到匹配的技能' : '还没有自己的技能'}
          description={
            keyword
              ? undefined
              : '上传一个包含 SKILL.md 的 ZIP 技能包，只有你自己能用；好用的话可以提交到空间。'
          }
        />
      ) : group ? (
        <>
          {rest.length > 0 ? (
            <CapabilitySection title={group.rest} count={rest.length}>
              {grid(rest)}
            </CapabilitySection>
          ) : null}
          {grouped.length > 0 ? (
            <CapabilitySection title={group.label} count={grouped.length} note={group.note}>
              {grid(grouped)}
            </CapabilitySection>
          ) : null}
        </>
      ) : (
        grid(rows)
      )}
      {slotItems('skills.mine.extra').map(({ Component }, index) => (
        <Component key={index} keyword={keyword} />
      ))}
      <MySkillDetail
        listed={skills.data?.find((skill) => skill.id === detailId)}
        onClose={() => setDetailId(undefined)}
      />
    </>
  );
}
