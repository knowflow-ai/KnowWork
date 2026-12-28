/** 别人维护的技能（市场里的、企业技能、内置技能）点名字看的详情：全文说明和几项附注，下面可以接正文。技能包不给下载 */
import type { ReactNode } from 'react';
import { DescriptionList } from '../../ui/DescriptionList';
import { Sheet } from '../../ui/Sheet';

export function SkillFactsSheet({
  title,
  description,
  facts,
  onClose,
  children,
}: {
  readonly title: string;
  readonly description: string;
  /** 空的不列 */
  readonly facts: readonly { readonly label: string; readonly value: ReactNode }[];
  readonly onClose: () => void;
  /** 接在附注下面的（例如 SKILL.md 正文），有它时抽屉宽一些 */
  readonly children?: ReactNode;
}) {
  return (
    <Sheet title={title} width={children ? 720 : 560} onClose={onClose}>
      <DescriptionList
        items={[{ label: '说明', value: description || '没写' }, ...facts.filter((fact) => fact.value)]}
      />
      {children}
    </Sheet>
  );
}
