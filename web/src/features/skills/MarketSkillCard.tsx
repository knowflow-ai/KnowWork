/**
 * 管理员上架的技能的卡片，两个页签共用。右下角始终有一个按钮：没装的是「安装」，装了就地变成「使用」；不能在输入框里点名的
 * （智能体按需要自己用）、有同名的没生效的，是一个点不了的「已安装」。「我的技能」页签里多一个「…」，里面是卸载。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import type { MarketSkill } from '../../api/skills';
import { CapabilityCard } from '../../ui/CapabilityCard';
import { RowActions } from '../admin/common';
import { SkillTextSection } from '../admin/skills/SkillPackage';
import { skillMark } from './marks';
import { INACTIVE_TEXT, versionText } from './model';
import { useMarketSkillContent, useSkillInstall } from './queries';
import type { SkillRow } from './rows';
import { SkillFactsSheet } from './SkillFactsSheet';
import { UseButton } from './UseButton';

function MarketSkillText({ skill }: { readonly skill: MarketSkill }) {
  return <SkillTextSection content={useMarketSkillContent(skill.key, skill.version)} />;
}

export function MarketSkillCard({
  row,
  skill,
  removable = false,
}: {
  readonly row: SkillRow;
  readonly skill: MarketSkill;
  /** 放「卸载」 */
  readonly removable?: boolean;
}) {
  const [viewing, setViewing] = useState(false);
  const { install, uninstall } = useSkillInstall();
  const mark = skillMark(skill.name, skill.source === 'bundled');
  const version = versionText(skill.version);
  const inactive = skill.installed ? skill.inactive : null;
  const primary = () => {
    if (!skill.installed)
      return (
        <Button
          color="primary"
          size="sm"
          aria-label={`安装「${row.title}」`}
          loading={install.pending}
          onClick={() => void install.run(skill.key)}
        >
          安装
        </Button>
      );
    if (skill.userInvocable && !inactive) return <UseButton row={row} />;
    return (
      <Button color="secondary" variant="outline" size="sm" disabled>
        已安装
      </Button>
    );
  };
  return (
    <>
      <CapabilityCard
        title={row.title}
        mark={mark.icon}
        hue={mark.hue}
        meta={['空间提供', skill.kindLabel, version].filter(Boolean).join(' · ')}
        description={row.description}
        note={inactive ? INACTIVE_TEXT[inactive] : undefined}
        status={inactive ? '没生效' : skill.installed && !skill.userInvocable ? '智能体按需要自己用' : ''}
        onOpen={() => setViewing(true)}
        actions={
          <>
            {removable ? (
              <RowActions
                menu
                label={`「${row.title}」的更多操作`}
                actions={[
                  {
                    key: 'uninstall',
                    label: '卸载',
                    danger: true,
                    disabled: uninstall.pending,
                    onClick: () => void uninstall.run(skill.key),
                  },
                ]}
              />
            ) : null}
            {primary()}
          </>
        }
      />
      {viewing ? (
        <SkillFactsSheet
          title={row.title}
          description={row.description}
          facts={[
            { label: '类型', value: skill.kindLabel },
            { label: '分类', value: skill.category },
            { label: '版本', value: version },
          ]}
          onClose={() => setViewing(false)}
        >
          <MarketSkillText skill={skill} />
        </SkillFactsSheet>
      ) : null}
    </>
  );
}
