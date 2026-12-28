/** 「技能」页（使用端）的查询与变更：市场、我的技能、提交到空间。 */
import { useQuery } from '@tanstack/react-query';
import {
  deleteSkill,
  getMarketSkillContent,
  getSkill,
  installSkill,
  listMarketSkills,
  listSkills,
  replaceDraft,
  setSkillEnabled,
  setSkillEnv,
  setSkillInstalled,
  type EnvChanges,
  submitSkill,
  withdrawSubmission,
  type Skill,
} from '../../api/skills';
import { useAction } from '../admin/useAction';
import { MENTION_OPTIONS_KEY } from '../chat/mentions/useMentionMenu';

export const MY_SKILL_KEYS = {
  all: ['me', 'skills'],
  mine: ['me', 'skills', 'mine'],
  market: ['me', 'skills', 'market'],
  marketContent: (key: string, version: string) => ['me', 'skills', 'market', 'content', key, version],
  detail: (id: string) => ['me', 'skills', 'detail', id],
} as const;

export const useMySkills = () =>
  useQuery({ queryKey: MY_SKILL_KEYS.mine, queryFn: () => listSkills('personal') });

/** 管理员上架给我的技能，各带装没装 */
export const useMarketSkills = () => useQuery({ queryKey: MY_SKILL_KEYS.market, queryFn: listMarketSkills });

/** 市场里一个技能的正文；按版本取，上架了新的一版就重新取 */
export const useMarketSkillContent = (key: string, version: string) =>
  useQuery({
    queryKey: MY_SKILL_KEYS.marketContent(key, version),
    queryFn: () => getMarketSkillContent(key),
  });

export const useMySkillDetail = (id: string | undefined) =>
  useQuery({
    queryKey: MY_SKILL_KEYS.detail(id ?? ''),
    queryFn: () => getSkill(id!, 'personal'),
    enabled: id !== undefined,
  });

// 装着哪些一变，输入框里能点名的也跟着变
const invalidate = [MY_SKILL_KEYS.all, MENTION_OPTIONS_KEY] as const;

/** 装、卸市场里的技能 */
export function useSkillInstall() {
  return {
    install: useAction((key: string) => setSkillInstalled(key, true), {
      invalidate,
      success: '已安装，新开的对话里就能用',
      failure: '没能安装，请稍后重试',
    }),
    uninstall: useAction((key: string) => setSkillInstalled(key, false), {
      invalidate,
      success: '已卸载',
      failure: '没能卸载，请稍后重试',
    }),
  };
}

export function useMySkillActions() {
  return {
    install: useAction((file: File) => installSkill(file, 'personal'), {
      invalidate,
      success: '已上传，新对话里就能用了',
      failure: '技能包没能上传',
    }),
    replace: useAction(({ skill, file }: { skill: Skill; file: File }) => replaceDraft(skill, file), {
      invalidate,
      success: '已换成新版本，新对话里生效',
      failure: '新版本没能上传',
    }),
    toggle: useAction(
      ({ skill, enabled }: { skill: Skill; enabled: boolean }) => setSkillEnabled(skill, enabled),
      { invalidate, failure: '没能切换' },
    ),
    remove: useAction((skill: Skill) => deleteSkill(skill), {
      invalidate,
      success: '已删除',
      failure: '没能删除',
    }),
    submit: useAction(({ skill, note }: { skill: Skill; note: string }) => submitSkill(skill, note), {
      invalidate,
      success: '已提交。管理员通过后会上架到市场',
      failure: '没能提交',
    }),
    withdraw: useAction((skill: Skill) => withdrawSubmission(skill), {
      invalidate,
      success: '已撤回提交',
      failure: '没能撤回',
    }),
    env: useAction(
      ({ skill, changes }: { skill: Skill; changes: EnvChanges }) => setSkillEnv(skill, changes),
      { invalidate, success: '已保存，新对话里加载这个技能后生效', failure: '环境变量没能保存' },
    ),
  };
}
