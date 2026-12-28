/**
 * 到达这个空间的技能，一个列表（同插件，capabilities/EntryList）：内置的、企业的（系统管理员发来的）、本空间的。
 * 内置和企业的只能定上不上架、给谁用、默认安装、分类，改不了内容，所以没有上传新版本、删除；本空间的有新的一版没发布时，
 * 直接露出来的动作是「发布新版本」，下架收进「…」。空间技能行尾还有扩展按类型给的动作（插槽 admin.skills.item.actions）。
 */
import { useRef, useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { FileUpload } from '@openai/apps-sdk-ui/components/Icon';
import { skillTitle, type Skill, type UpperSkill } from '../../../api/skills';
import { readableError } from '../../../api/http';
import { Skeleton } from '../../../ui/Skeleton';
import { categoriesOf } from '../../capabilities/CapabilityList';
import { CategoryDialog } from '../../capabilities/CategoryDialog';
import { EntryList, type Entry } from '../../capabilities/EntryList';
import { modeActions } from '../../capabilities/modeActions';
import { PublishDialog } from '../../capabilities/PublishDialog';
import { useItemActions } from '../../skills/itemActions';
import { skillMark } from '../../skills/marks';
import { versionText } from '../../skills/model';
import { SkillFactsSheet } from '../../skills/SkillFactsSheet';
import type { RowAction } from '../common';
import { EVERYONE, useGrantsList, usersOf, usersText, useUsersAction } from '../grants/users';
import { UsersDialog } from '../grants/UsersSelect';
import { EnvDialog } from './EnvDialog';
import { useSkillActions, useSkills, useUpperSkillActions, useUpperSkills } from './queries';
import { SkillDetail } from './SkillDetail';
import { ReleaseSkillDialog, ShelveSkillDialog } from './SkillPublishDialogs';
import { envNote, modeOf, newVersionText, shadowNote, UPPER_SOURCE_TEXT, upperModeOf } from './skillsModel';
import { ZipPicker, type ZipPickerHandle } from './ZipPicker';

type Opened =
  | { readonly kind: 'detail' | 'shelve' | 'release' | 'users' | 'category' | 'env'; readonly skill: Skill }
  | {
      readonly kind: 'upper-detail' | 'upper-shelve' | 'upper-users' | 'upper-category';
      readonly upper: UpperSkill;
    };

export function SpaceSkills() {
  const skills = useSkills();
  const upper = useUpperSkills();
  const grants = useGrantsList();
  const own = useSkillActions();
  const uppers = useUpperSkillActions();
  const saveUsers = useUsersAction();
  const extension = useItemActions('admin.skills.item.actions');
  const [opened, setOpened] = useState<Opened>();
  const [replacing, setReplacing] = useState<Skill>();
  const uploader = useRef<ZipPickerHandle>(null);
  const replacer = useRef<ZipPickerHandle>(null);
  const close = () => setOpened(undefined);

  const upperUsers = (skill: UpperSkill) =>
    skill.narrowed ? usersOf(grants.data, skill.resource) : [EVERYONE];

  const upperEntry = (skill: UpperSkill): Entry => {
    const name = skillTitle(skill);
    const mark = skillMark(skill.name, skill.source === 'bundled');
    const { main, more } = modeActions(
      name,
      { mode: upperModeOf(skill) },
      ({ mode }) =>
        void uppers.shelve.run({
          key: skill.key,
          off: mode === 'off',
          ...(mode === 'off' ? {} : { defaultInstall: mode === 'on' }),
        }),
      () => setOpened({ kind: 'upper-shelve', upper: skill }),
    );
    return {
      id: skill.key,
      name,
      packageName: skill.name,
      mark: mark.icon,
      hue: mark.hue,
      version: versionText(skill.version),
      description: skill.description,
      source: UPPER_SOURCE_TEXT[skill.source],
      kind: skill.kindLabel,
      category: skill.category,
      users: usersText(upperUsers(skill)),
      mode: upperModeOf(skill),
      onOpen: () => setOpened({ kind: 'upper-detail', upper: skill }),
      main,
      more: [
        ...more,
        {
          key: 'users',
          label: '设置使用范围',
          onClick: () => setOpened({ kind: 'upper-users', upper: skill }),
        },
        {
          key: 'category',
          label: '改分类',
          onClick: () => setOpened({ kind: 'upper-category', upper: skill }),
        },
      ],
    };
  };

  const ownEntry = (skill: Skill): Entry => {
    const name = skillTitle(skill);
    const mode = modeOf(skill);
    const { main, more } = modeActions(
      name,
      { mode },
      (change) =>
        void (change.mode === 'off'
          ? own.takeDown.run(skill)
          : own.shelve.run({ skill, defaultInstall: change.mode === 'on' })),
      () => setOpened({ kind: 'shelve', skill }),
    );
    const newVersion = newVersionText(skill);
    const release: RowAction = {
      key: 'release',
      label: '发布新版本',
      onClick: () => setOpened({ kind: 'release', skill }),
    };
    const notes = [shadowNote(skill), newVersion, envNote(skill)].filter(Boolean);
    return {
      id: skill.id,
      name,
      packageName: skill.name,
      mark: skillMark(skill.name, false).icon,
      version: versionText(skill.publishedVersion ?? skill.draft?.version),
      description: skill.description,
      note: notes.map((note) => (
        <span key={note} className="kw-secondary">
          {note}
        </span>
      )),
      source: '空间',
      kind: skill.kindLabel,
      category: skill.category,
      users: usersText(usersOf(grants.data, `skill:${skill.id}`)),
      mode,
      onOpen: () => setOpened({ kind: 'detail', skill }),
      main: newVersion ? release : main,
      more: [
        ...(newVersion ? [main] : []),
        ...more,
        ...extension.actionsOf(skill),
        { key: 'users', label: '设置使用范围', onClick: () => setOpened({ kind: 'users', skill }) },
        { key: 'category', label: '改分类', onClick: () => setOpened({ kind: 'category', skill }) },
        ...((skill.draft ?? skill.published)?.env.length
          ? [{ key: 'env', label: '填写环境变量', onClick: () => setOpened({ kind: 'env', skill }) }]
          : []),
        {
          key: 'replace',
          label: '上传新版本',
          onClick: () => {
            setReplacing(skill);
            replacer.current?.open();
          },
        },
        {
          key: 'delete',
          label: '删除',
          danger: true,
          confirm: `删除「${name}」？装了它的成员对话里就没有了，发布过的版本也一并删除，此操作不可撤销`,
          onClick: () => void own.remove.run(skill),
        },
      ],
    };
  };

  if (skills.isPending || upper.isPending) return <Skeleton rows={6} />;
  const failed = skills.error ?? upper.error;
  const uppersShown = upper.data ?? [];
  const known = categoriesOf([...uppersShown, ...(skills.data ?? [])]);
  return (
    <>
      <EntryList
        noun="技能"
        entries={[
          ...uppersShown.filter((skill) => skill.source === 'bundled').map(upperEntry),
          ...uppersShown.filter((skill) => skill.source === 'platform').map(upperEntry),
          ...(skills.data ?? []).map(ownEntry),
        ]}
        loading={skills.isFetching || upper.isFetching}
        empty={
          failed
            ? readableError(failed, '技能列表没有加载出来')
            : '还没有技能。上传一个包含 SKILL.md 的 ZIP 技能包开始'
        }
        actions={
          <Button color="primary" loading={own.install.pending} onClick={() => uploader.current?.open()}>
            <FileUpload />
            上传技能包
          </Button>
        }
      />
      <ZipPicker ref={uploader} onPick={(file) => void own.install.run(file)} />
      <ZipPicker
        ref={replacer}
        onPick={(file) => (replacing ? void own.replace.run({ skill: replacing, file }) : undefined)}
      />
      {extension.dialogs}
      {opened?.kind === 'detail' ? <SkillDetail skillId={opened.skill.id} onClose={close} /> : null}
      {opened?.kind === 'shelve' ? <ShelveSkillDialog skill={opened.skill} onClose={close} /> : null}
      {opened?.kind === 'release' ? <ReleaseSkillDialog skill={opened.skill} onClose={close} /> : null}
      {opened?.kind === 'users' ? (
        <UsersDialog
          title={`「${skillTitle(opened.skill)}」给谁用`}
          initial={usersOf(grants.data, `skill:${opened.skill.id}`)}
          pending={saveUsers.pending}
          onSave={(subjects) => saveUsers.run({ resource: `skill:${opened.skill.id}`, subjects })}
          onClose={close}
        />
      ) : null}
      {opened?.kind === 'category' ? (
        <CategoryDialog
          title={skillTitle(opened.skill)}
          initial={opened.skill.category}
          known={known}
          pending={own.category.pending}
          onSave={(category) => own.category.run({ skill: opened.skill, category })}
          onClose={close}
        />
      ) : null}
      {opened?.kind === 'env' ? (
        <EnvDialog
          name={skillTitle(opened.skill)}
          env={(opened.skill.draft ?? opened.skill.published)?.env ?? []}
          filled={opened.skill.envFilled}
          hosts={opened.skill.envHosts}
          pending={own.env.pending}
          onSave={(changes) => own.env.run({ skill: opened.skill, changes })}
          onClose={close}
        />
      ) : null}
      {opened?.kind === 'upper-detail' ? (
        <SkillFactsSheet
          title={skillTitle(opened.upper)}
          description={opened.upper.description}
          facts={[
            {
              label: '来源',
              value: opened.upper.source === 'platform' ? '企业技能，由系统管理员维护' : '内置技能，产品自带',
            },
            { label: '类型', value: opened.upper.kindLabel },
            { label: '分类', value: opened.upper.category },
            { label: '版本', value: versionText(opened.upper.version) },
            { label: '给谁用', value: usersText(upperUsers(opened.upper)) },
          ]}
          onClose={close}
        />
      ) : null}
      {opened?.kind === 'upper-shelve' ? (
        <PublishDialog
          title={skillTitle(opened.upper)}
          pending={uppers.shelve.pending}
          onPublish={(mode) =>
            uppers.shelve.run({ key: opened.upper.key, off: false, defaultInstall: mode === 'on' })
          }
          onClose={close}
        />
      ) : null}
      {opened?.kind === 'upper-users' ? (
        <UsersDialog
          title={`「${skillTitle(opened.upper)}」给谁用`}
          initial={upperUsers(opened.upper)}
          pending={uppers.users.pending}
          onSave={(subjects) => uppers.users.run({ key: opened.upper.key, subjects })}
          onClose={close}
        />
      ) : null}
      {opened?.kind === 'upper-category' ? (
        <CategoryDialog
          title={skillTitle(opened.upper)}
          initial={opened.upper.category}
          known={known}
          pending={uppers.category.pending}
          onSave={(category) => uppers.category.run({ key: opened.upper.key, category })}
          onClose={close}
        />
      ) : null}
    </>
  );
}
