/**
 * 「可以用的」：我在对话里能用的全部技能，只读。卡片按来源分组（空间、内置、我的），上面搜索和来源筛选（卡片，
 * 插件页同一套 ui/CapabilityCard）。
 */
import { useMemo, useState } from 'react';
import { Bolt } from '@openai/apps-sdk-ui/components/Icon';
import { SegmentedControl } from '@openai/apps-sdk-ui/components/SegmentedControl';
import type { AvailableSkill, SkillSource } from '../../api/skills';
import { readableError } from '../../api/http';
import { CapabilityCard, CapabilityGrid, CapabilitySection } from '../../ui/CapabilityCard';
import { Empty } from '../../ui/Empty';
import { SearchInput } from '../../ui/SearchInput';
import { Skeleton } from '../../ui/Skeleton';
import { Toolbar } from '../admin/AdminPage';
import { filterByKeyword, SOURCE_TEXT } from './model';
import { useAvailableSkills } from './queries';

/** 分组的先后：企业、空间、内置、我的 */
const ORDER: readonly SkillSource[] = ['platform', 'workspace', 'bundled', 'personal'];

const metaOf = (skill: AvailableSkill) =>
  [SOURCE_TEXT[skill.source], skill.version].filter(Boolean).join(' · ');

export function AvailableTab() {
  const [keyword, setKeyword] = useState('');
  const [source, setSource] = useState<SkillSource | 'all'>('all');
  const skills = useAvailableSkills();
  const rows = useMemo(() => filterByKeyword(skills.data ?? [], keyword), [skills.data, keyword]);
  const present = ORDER.filter((item) => (skills.data ?? []).some((skill) => skill.source === item));
  const groups = present
    .filter((item) => source === 'all' || source === item)
    .map((item) => ({ source: item, skills: rows.filter((skill) => skill.source === item) }))
    .filter((group) => group.skills.length > 0);
  return (
    <>
      <Toolbar
        left={
          <>
            <SearchInput placeholder="搜索技能名称或说明" value={keyword} onChange={setKeyword} />
            {present.length > 1 ? (
              <SegmentedControl<SkillSource | 'all'> aria-label="来源" value={source} onChange={setSource}>
                <SegmentedControl.Option value="all">全部</SegmentedControl.Option>
                {present.map((item) => (
                  <SegmentedControl.Option key={item} value={item}>
                    {SOURCE_TEXT[item]}
                  </SegmentedControl.Option>
                ))}
              </SegmentedControl>
            ) : null}
          </>
        }
      />
      {skills.isPending ? (
        <Skeleton rows={6} />
      ) : skills.isError ? (
        <p className="kw-secondary-text">{readableError(skills.error, '技能列表没有加载出来')}</p>
      ) : groups.length === 0 ? (
        <Empty title={keyword ? '没有找到匹配的技能' : '还没有能用的技能'} />
      ) : (
        groups.map((group) => (
          <CapabilitySection key={group.source} title={SOURCE_TEXT[group.source]} count={group.skills.length}>
            <CapabilityGrid>
              {group.skills.map((skill) => (
                <CapabilityCard
                  key={`${skill.source}:${skill.name}`}
                  title={skill.name}
                  mark={<Bolt />}
                  meta={metaOf(skill)}
                  description={skill.description}
                />
              ))}
            </CapabilityGrid>
          </CapabilitySection>
        ))
      )}
    </>
  );
}
