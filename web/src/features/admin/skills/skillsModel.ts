/** 技能列表的显示规则：状态（同一含义全站同一颜色）与搜索。 */
import { missingEnv, type Skill, type SkillEnv, type UpperSkill } from '../../../api/skills';
import type { Mode } from '../../capabilities/modeActions';
import { versionText } from '../../skills/model';

export type SkillState = 'published' | 'draft' | 'disabled';

/** 管理表格里的状态圆点（界面规范 3.3）。 */
export const SKILL_STATE: Record<SkillState, { status: 'success' | 'default' | 'warning'; text: string }> = {
  published: { status: 'success', text: '已发布' },
  draft: { status: 'warning', text: '草稿' },
  disabled: { status: 'default', text: '已停用' },
};

/** 停用优先：停用的技能不管有没有发布，对话里都用不了。 */
export function skillState(skill: Skill): SkillState {
  if (!skill.enabled) return 'disabled';
  return skill.status === 'published' ? 'published' : 'draft';
}

/** 草稿里有还没发布的改动（包括从没发布过）。 */
export const canPublish = (skill: Skill): boolean => skill.status === 'draft' || skill.hasUnpublishedChanges;

/** 空间技能上没上架：发布过、启用着就是上架；要不要默认安装是上架的一个选项 */
export function modeOf(skill: Skill): Mode {
  if (skillState(skill) !== 'published') return 'off';
  return skill.defaultInstall ? 'on' : 'optional';
}

/** 上层技能的来源 */
export const UPPER_SOURCE_TEXT = { platform: '企业', bundled: '内置' } as const;

/** 企业技能、内置技能在本空间上没上架 */
export function upperModeOf(skill: UpperSkill): Mode {
  if (skill.off) return 'off';
  return skill.defaultInstall ? 'on' : 'optional';
}

const MODE_TEXT: Record<Mode, string> = { off: '未上架', optional: '已上架', on: '已上架，默认安装' };
export const modeText = (skill: Skill): string => MODE_TEXT[modeOf(skill)];

/** 已经上架、又有新的一版没发布 */
export function newVersionText(skill: Skill): string | undefined {
  if (modeOf(skill) === 'off' || !skill.hasUnpublishedChanges) return undefined;
  const version = versionText(skill.draft?.version);
  return version && version !== skill.publishedVersion ? `有新版本 ${version}` : '有新版本';
}

/** 发布时默认用技能包里写的版本号，没写就让服务端自动编号。 */
export const defaultVersion = (skill: Skill): string => skill.draft?.version ?? '';

/** 空间技能已发布、已启用，却被企业技能顶掉了（不看企业技能收窄给了谁，提醒管理员）。 */
export function shadowNote(skill: Skill): string | undefined {
  if (!skill.enabled || skill.status !== 'published' || !skill.inactive) return undefined;
  return skill.inactive === 'tool_claimed' ? '工具被企业技能占用，没生效' : '被同名的企业技能顶掉，没生效';
}

/** 还没填的必填环境变量（列表里提示，技能照样进对话，跑到要用的地方会出错）。 */
export function envNote(skill: Skill): string | undefined {
  const missing = missingEnv(skill);
  return missing.length > 0 ? `还没填环境变量 ${missing.join('、')}` : undefined;
}

/** 要交给服务端的改动：填了的给新值，勾了清空的给 null，其余不交。 */
/** 对话框里「允许发往」一栏打开时的内容：管理员填过的优先，其次技能作者写的；只进环境变量的没有这一栏。 */
export function initialHosts(
  env: readonly SkillEnv[],
  filled: Readonly<Record<string, readonly string[]>>,
): Record<string, string> {
  return Object.fromEntries(
    env
      .filter((spec) => spec.inject !== 'env')
      .map((spec) => [spec.name, (filled[spec.name] ?? spec.hosts).join(', ')]),
  );
}

/** 只交改了的域名：逗号（中英文都行）或空白分隔、转小写；清空交 null（回到作者写的）。 */
export function hostsChanges(
  typed: Readonly<Record<string, string>>,
  initial: Readonly<Record<string, string>>,
): Record<string, string[] | null> {
  const changes: Record<string, string[] | null> = {};
  for (const [name, value] of Object.entries(typed)) {
    if (value === (initial[name] ?? '')) continue;
    const hosts = value
      .split(/[\s,，]+/)
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean);
    changes[name] = hosts.length > 0 ? hosts : null;
  }
  return changes;
}

export function envChanges(
  typed: Readonly<Record<string, string>>,
  cleared: ReadonlySet<string>,
): Record<string, string | null> {
  const changes: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(typed)) if (value) changes[name] = value;
  for (const name of cleared) changes[name] = null;
  return changes;
}
