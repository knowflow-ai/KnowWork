/** 技能页的一行：市场里的（管理员上架的）和自己的归成一样的，两个页签共用 */
import { skillTitle, type MarketSkill, type Skill } from '../../api/skills';
import type { CapabilityItem } from '../capabilities/CapabilityList';
import { useMarketSkills, useMySkills } from './queries';

export interface SkillRow extends CapabilityItem {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** 管理员上架的 */
  readonly market?: MarketSkill;
  /** 自己的 */
  readonly own?: Skill;
}

const marketRow = (skill: MarketSkill): SkillRow => ({
  id: skill.key,
  name: skill.name,
  title: skillTitle(skill),
  description: skill.description,
  category: skill.category,
  market: skill,
});

const ownRow = (skill: Skill): SkillRow => ({
  id: skill.id,
  name: skill.name,
  title: skillTitle(skill),
  description: skill.description,
  category: '',
  own: skill,
});

export const matches = (row: SkillRow, keyword: string): boolean =>
  `${row.title} ${row.name} ${row.description}`.toLowerCase().includes(keyword.trim().toLowerCase());

export function useSkillRows() {
  const market = useMarketSkills();
  const mine = useMySkills();
  return {
    pending: market.isPending || mine.isPending,
    error: market.error ?? mine.error,
    market: (market.data ?? []).map(marketRow),
    /** 装了的在前，自己的在后 */
    installed: [
      ...(market.data ?? []).filter((skill) => skill.installed).map(marketRow),
      ...(mine.data ?? []).map(ownRow),
    ],
  };
}
