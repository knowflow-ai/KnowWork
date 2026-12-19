/**
 * 「可以用的」：我在对话里能用的全部技能，只读。卡片按来源分组（空间、内置、我的），上面搜索（卡片，
 * 插件页同一套 ui/CapabilityCard）。卡片右下角「在对话里用」：进新对话，输入框里已经点名这个技能
 * （同问数的「去问」，带着 mentions 进 /chat）。原来在右上角、鼠标移上去才出现，2026-12-12 起技能、插件、专家的卡片
 * 统一成底部一个动作，一直显示。
 */
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { skillTitle, type AvailableSkill, type SkillSource } from '../../api/skills';
import { readableError } from '../../api/http';
import { CapabilityCard, CapabilityGrid, CapabilitySection } from '../../ui/CapabilityCard';
import { Empty } from '../../ui/Empty';
import { SearchInput } from '../../ui/SearchInput';
import { Skeleton } from '../../ui/Skeleton';
import { Toolbar } from '../admin/AdminPage';
import type { NewChatState } from '../chat/ChatPage';
import { skillMark } from './marks';
import { filterByKeyword, SOURCE_TEXT, versionText } from './model';
import { useAvailableSkills } from './queries';

/** 分组的先后：企业、空间、内置、我的 */
const ORDER: readonly SkillSource[] = ['platform', 'workspace', 'bundled', 'personal'];

const metaOf = (skill: AvailableSkill) =>
  [skill.kindLabel, SOURCE_TEXT[skill.source], versionText(skill.version)].filter(Boolean).join(' · ');

/** 在对话里用：新对话，输入框里点名这个技能（胶囊写给人看的名字，宿主按内部名 id 加载） */
function UseInChat({ skill }: { readonly skill: AvailableSkill }) {
  const navigate = useNavigate();
  const title = skillTitle(skill);
  const state: NewChatState = { mentions: [{ type: 'skill', id: skill.name, name: title }] };
  return (
    <Button
      color="secondary"
      variant="outline"
      size="sm"
      aria-label={`在对话里用「${title}」`}
      onClick={() => navigate('/chat', { state })}
    >
      在对话里用
    </Button>
  );
}

export function AvailableTab() {
  const [keyword, setKeyword] = useState('');
  const skills = useAvailableSkills();
  const rows = useMemo(() => filterByKeyword(skills.data ?? [], keyword), [skills.data, keyword]);
  // 按来源分组（分组标题就是来源），不另设来源筛选：「我的」原来在页签和筛选里各出现一次（2026-12-12 去掉筛选）
  const groups = ORDER.map((item) => ({
    source: item,
    skills: rows.filter((skill) => skill.source === item),
  })).filter((group) => group.skills.length > 0);
  return (
    <>
      <Toolbar
        left={<SearchInput placeholder="搜索技能名称或说明" value={keyword} onChange={setKeyword} />}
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
              {group.skills.map((skill) => {
                const mark = skillMark(skill.name, skill.source === 'bundled');
                return (
                  <CapabilityCard
                    key={`${skill.source}:${skill.name}`}
                    title={skillTitle(skill)}
                    mark={mark.icon}
                    hue={mark.hue}
                    meta={metaOf(skill)}
                    description={skill.description}
                    actions={<UseInChat skill={skill} />}
                  />
                );
              })}
            </CapabilityGrid>
          </CapabilitySection>
        ))
      )}
    </>
  );
}
