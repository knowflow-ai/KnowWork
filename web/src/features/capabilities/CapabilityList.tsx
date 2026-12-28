/**
 * 能力的卡片列表（插件页、技能页的「市场」「已安装」）：上面搜索，有两个以上分类时多一排分类按钮，下面卡片网格；要单独放一段的
 * （group，例如自动学来的技能）排在后面，再后面是扩展加的一块。卡片长什么样由用的地方画。
 */
import { Fragment, useState, type ReactNode } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { CapabilityGrid, CapabilitySection } from '../../ui/CapabilityCard';
import { Empty } from '../../ui/Empty';
import { SearchInput } from '../../ui/SearchInput';

export interface CapabilityItem {
  readonly id: string;
  /** 没填为空：只在「全部」里 */
  readonly category: string;
}

/** 单独放一段的 */
export interface CapabilityGroup {
  readonly label: string;
  readonly note?: ReactNode;
  readonly ids: ReadonlySet<string>;
}

/** 有哪些分类，按出现的先后 */
export const categoriesOf = (items: readonly { readonly category: string }[]): readonly string[] => [
  ...new Set(items.map((item) => item.category).filter(Boolean)),
];

export function CapabilityList<T extends CapabilityItem>({
  items,
  matches,
  placeholder,
  byCategory = false,
  group,
  extra,
  empty,
  children,
}: {
  readonly items: readonly T[];
  readonly matches: (item: T, keyword: string) => boolean;
  readonly placeholder: string;
  readonly byCategory?: boolean;
  readonly group?: CapabilityGroup;
  /** 最后面加的一块，拿得到搜索的字 */
  readonly extra?: (keyword: string) => ReactNode;
  /** 一个都没有时放的；搜不到、这一类没有时另有说法 */
  readonly empty: ReactNode;
  readonly children: (item: T) => ReactNode;
}) {
  const [keyword, setKeyword] = useState('');
  const [chosen, setChosen] = useState('');
  if (items.length === 0)
    return (
      <>
        {empty}
        {extra?.('')}
      </>
    );
  const categories = byCategory ? categoriesOf(items) : [];
  // 选着的那一类没了（刚下架）就回到全部
  const category = categories.includes(chosen) ? chosen : '';
  const shown = items.filter((item) => (!category || item.category === category) && matches(item, keyword));
  const grouped = group ? shown.filter((item) => group.ids.has(item.id)) : [];
  const rest = group ? shown.filter((item) => !group.ids.has(item.id)) : shown;
  const grid = (list: readonly T[]) => (
    <CapabilityGrid>
      {list.map((item) => (
        <Fragment key={item.id}>{children(item)}</Fragment>
      ))}
    </CapabilityGrid>
  );
  return (
    <>
      <div className="kw-cap-filter">
        <SearchInput placeholder={placeholder} value={keyword} onChange={setKeyword} />
        {categories.length > 1 ? (
          <div className="kw-cap-categories" role="group" aria-label="分类">
            {['', ...categories].map((name) => (
              <Button
                key={name}
                color="secondary"
                variant={name === category ? 'soft' : 'ghost'}
                size="sm"
                pill
                aria-pressed={name === category}
                onClick={() => setChosen(name)}
              >
                {name || '全部'}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {shown.length === 0 ? <Empty title="没有找到匹配的" /> : null}
      {rest.length > 0 ? grid(rest) : null}
      {group && grouped.length > 0 ? (
        <CapabilitySection title={group.label} count={grouped.length} note={group.note}>
          {grid(grouped)}
        </CapabilitySection>
      ) : null}
      {extra?.(keyword)}
    </>
  );
}
