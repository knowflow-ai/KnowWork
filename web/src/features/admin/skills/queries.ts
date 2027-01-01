/** 技能管理页的查询与变更：空间技能，以及成员提交上来待审核的个人技能。 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  approveSubmission,
  deleteSkill,
  getSkill,
  getSubmission,
  installSkill,
  listPendingSubmissions,
  listSkills,
  listUpperSkills,
  publishSkill,
  rejectSubmission,
  replaceDraft,
  setSkillCategory,
  setSkillEnabled,
  setSkillEnv,
  type EnvChanges,
  setUpperSkillCategory,
  setUpperSkillOff,
  setUpperSkillUsers,
  type PublishInput,
  type Skill,
} from '../../../api/skills';
import { ApiError } from '../../../api/http';
import { setResourceUsers } from '../../../api/workspace';
import { listSkillRuns, skillRunSummary, type SkillRunStatus } from '../../../api/skillRuns';
import { MY_SKILL_KEYS } from '../../skills/queries';
import { KEYS } from '../queries';
import { useAction } from '../useAction';

export const SKILL_KEYS = {
  list: ['admin', 'skills'],
  detail: (id: string) => ['admin', 'skills', id],
  pending: ['admin', 'skill-submissions'],
  upper: ['admin', 'platform-skills'],
  submission: (id: string) => ['admin', 'skill-submissions', id],
} as const;

export const useSkills = () =>
  useQuery({ queryKey: SKILL_KEYS.list, queryFn: () => listSkills('workspace') });

export const useSkillDetail = (id: string | undefined) =>
  useQuery({
    queryKey: SKILL_KEYS.detail(id ?? ''),
    queryFn: () => getSkill(id!, 'workspace'),
    enabled: id !== undefined,
  });

const DAY_MS = 24 * 60 * 60 * 1000;
/** 时间段在取数时才按当下往前推（渲染时不读时钟）。 */
const sinceOf = (days: string) => new Date(Date.now() - Number(days) * DAY_MS).toISOString();

export interface SkillRunQuery {
  readonly days: string;
  readonly status?: SkillRunStatus;
  readonly version?: string;
}

export const useSkillRunSummary = (skillId: string, days: string) =>
  useQuery({
    queryKey: [...SKILL_KEYS.detail(skillId), 'runs', 'summary', days],
    queryFn: () => skillRunSummary(skillId, sinceOf(days)),
  });

export const useSkillRuns = (skillId: string, { days, status, version }: SkillRunQuery) =>
  useInfiniteQuery({
    queryKey: [...SKILL_KEYS.detail(skillId), 'runs', days, status, version],
    queryFn: ({ pageParam }) => listSkillRuns(skillId, { since: sinceOf(days), status, version }, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next ?? undefined,
  });

// 上架、下架后，使用端技能页（含自己的市场）也跟着变
const invalidate = [SKILL_KEYS.list, MY_SKILL_KEYS.all] as const;
const SHELVED = '已保存，新开的对话生效';

export function useSkillActions() {
  return {
    install: useAction((file: File) => installSkill(file, 'workspace'), {
      invalidate,
      success: '已上传，上架后成员才看得到',
      failure: '技能包没能上传',
    }),
    replace: useAction(({ skill, file }: { skill: Skill; file: File }) => replaceDraft(skill, file), {
      invalidate,
      success: '已上传新版本，发布后生效',
      failure: '新版本没能上传',
    }),
    // 上架时顺带发布还没发布的那一版
    publish: useAction(({ skill, ...input }: { skill: Skill } & PublishInput) => publishSkill(skill, input), {
      invalidate,
      success: SHELVED,
      failure: '没能上架，请稍后重试',
    }),
    release: useAction(({ skill, ...input }: { skill: Skill } & PublishInput) => publishSkill(skill, input), {
      invalidate,
      success: '已发布新版本，新开的对话生效',
      failure: '没能发布，请稍后重试',
    }),
    // 上架已经发布过的，也用来改要不要默认安装
    shelve: useAction(
      ({ skill, defaultInstall }: { skill: Skill; defaultInstall: boolean }) =>
        setSkillEnabled(skill, true, defaultInstall),
      { invalidate, success: SHELVED, failure: '没能保存，请稍后重试' },
    ),
    takeDown: useAction((skill: Skill) => setSkillEnabled(skill, false), {
      invalidate,
      success: '已下架',
      failure: '没能下架，请稍后重试',
    }),
    category: useAction(
      ({ skill, category }: { skill: Skill; category: string }) => setSkillCategory(skill, category),
      { invalidate, success: '已保存分类', failure: '没能保存，请稍后重试' },
    ),
    remove: useAction((skill: Skill) => deleteSkill(skill), {
      invalidate,
      success: '已删除',
      failure: '没能删除',
    }),
    env: useAction(
      ({ skill, changes }: { skill: Skill; changes: EnvChanges }) => setSkillEnv(skill, changes),
      { invalidate, success: '已保存，新对话里加载这个技能后生效', failure: '环境变量没能保存' },
    ),
  };
}

/** 待审核的提交（技能页的标签、侧栏菜单上的数、使用端给管理员的提醒都用它）。refetchInterval：开着页面时隔多久再取 */
export const usePendingSubmissions = (enabled = true, refetchInterval?: number) =>
  useQuery({ queryKey: SKILL_KEYS.pending, queryFn: listPendingSubmissions, enabled, refetchInterval });

export const useSubmission = (id: string | undefined) =>
  useQuery({
    queryKey: SKILL_KEYS.submission(id ?? ''),
    queryFn: () => getSubmission(id!),
    enabled: id !== undefined,
  });

export interface ApproveInput {
  readonly defaultInstall: boolean;
  readonly id: string;
  /** 第一次进空间时选的「给谁用」（授权主体，如 role:editor、dept:x）；null 是不改（以后的版本保留原来的） */
  readonly grantTo: readonly string[] | null;
}

/** 通过后按选的设置「给谁用」（第一次进空间时服务端已默认全体成员，这里换成选的）。失败不回滚通过，提示到技能详情里改。 */
async function approveAndGrant({ id, grantTo, defaultInstall }: ApproveInput): Promise<Skill> {
  const skill = await approveSubmission(id, defaultInstall);
  if (grantTo === null) return skill;
  try {
    await setResourceUsers(`skill:${skill.id}`, grantTo);
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 0;
    throw new ApiError(status, '已通过，但「给谁用」没能保存，请到「技能列表」里改');
  }
  return skill;
}

const reviewed = [SKILL_KEYS.pending, SKILL_KEYS.list, ['admin', 'grants'], MY_SKILL_KEYS.all] as const;

export function useSubmissionActions() {
  return {
    approve: useAction(approveAndGrant, {
      invalidate: reviewed,
      success: '已通过，上架到市场了',
      failure: '没能通过',
    }),
    reject: useAction(({ id, reason }: { id: string; reason: string }) => rejectSubmission(id, reason), {
      invalidate: reviewed,
      success: '已退回，作者能看到原因',
      failure: '没能退回',
    }),
  };
}

/** 到达本空间的企业技能与内置技能。 */
export const useUpperSkills = () => useQuery({ queryKey: SKILL_KEYS.upper, queryFn: listUpperSkills });

const upperChanged = [SKILL_KEYS.upper, SKILL_KEYS.list, MY_SKILL_KEYS.all] as const;

export function useUpperSkillActions() {
  return {
    shelve: useAction(
      ({ key, off, defaultInstall }: { key: string; off: boolean; defaultInstall?: boolean }) =>
        setUpperSkillOff(key, off, defaultInstall),
      { invalidate: upperChanged, success: SHELVED, failure: '没能保存，请稍后重试' },
    ),
    category: useAction(
      ({ key, category }: { key: string; category: string }) => setUpperSkillCategory(key, category),
      { invalidate: upperChanged, success: '已保存分类', failure: '没能保存，请稍后重试' },
    ),
    users: useAction(
      ({ key, subjects }: { key: string; subjects: readonly string[] }) => setUpperSkillUsers(key, subjects),
      { invalidate: [...upperChanged, KEYS.grants], success: '已保存给谁用', failure: '没能保存' },
    ),
  };
}
