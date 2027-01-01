/** 分组内的搜索框。搜索词留在弹层内，选中时由调用方替换正文里的 @ 触发词。 */
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Search } from '@openai/apps-sdk-ui/components/Icon';
import { MENTION_MENU_ID } from './useMentionMenu';

export function MentionSearch({
  label,
  value,
  active,
  onChange,
  onBack,
  onKeyDown,
}: {
  readonly label: string;
  readonly value: string;
  readonly active?: string;
  readonly onChange: (value: string) => void;
  readonly onBack: () => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  return (
    <label className="kw-mention-search" onMouseDown={(e) => e.stopPropagation()}>
      <Search />
      <input
        ref={input}
        role="combobox"
        aria-expanded="true"
        aria-controls={MENTION_MENU_ID}
        aria-activedescendant={active}
        aria-label={label}
        placeholder={label}
        value={value}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          // 各组遵循同一规则，已有搜索词时让浏览器正常移动光标。
          if (event.key === 'ArrowLeft') {
            if (!value) {
              event.preventDefault();
              event.stopPropagation();
              onBack();
            }
            return;
          }
          onKeyDown?.(event);
        }}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
