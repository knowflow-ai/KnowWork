/**
 * 回答下方的说明（events/notices.ts）：一行一条，说明色小字。和插件有关、插件有界面、这里能打开的，后面接「 · 打开」；
 * 刚装好、执行的一方还没换上的（本机对话，ConversationPlugins.waiting），「打开」置灰、后面写「（正在装上）」；
 * 带链接的再接「 · 去管理」这类。说明标了改过技能的（changedSkills，例如创造模式刚装了一个），第一次看到时让技能相关的
 * 缓存失效：输入框 @ 与 / 菜单、技能页立刻列出新技能，不用等缓存过期。
 */
import { useContext, useEffect } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { Link } from 'react-router';
import { MY_SKILL_KEYS } from '../../skills/queries';
import { MENTION_OPTIONS_KEY } from '../mentions/useMentionMenu';
import { useConversationPluginsContext } from '../../plugins/conversationPlugins';
import type { AnswerNotice } from '../events/notices';

/** 这个页面里已经处理过的改了技能的说明：同一条只让缓存失效一次（翻看历史对话时不反复重取） */
const seenSkillChanges = new Set<string>();

function useSkillChanges(notices: readonly AnswerNotice[]): void {
  // 不要求外面一定有查询客户端（只画说明的地方、测试里可能没有）：没有就不刷新
  const client = useContext(QueryClientContext);
  const changed = notices
    .filter((notice) => notice.changedSkills && !seenSkillChanges.has(notice.key))
    .map((notice) => notice.key)
    .join('\n');
  useEffect(() => {
    if (!changed || !client) return;
    for (const key of changed.split('\n')) seenSkillChanges.add(key);
    void client.invalidateQueries({ queryKey: MENTION_OPTIONS_KEY });
    void client.invalidateQueries({ queryKey: MY_SKILL_KEYS.all });
  }, [changed, client]);
}

export function AnswerNotices({ notices }: { readonly notices: readonly AnswerNotice[] }) {
  const here = useConversationPluginsContext();
  useSkillChanges(notices);
  if (notices.length === 0) return null;
  return (
    <div className="kw-answer-notices">
      {notices.map((notice) => {
        const open = notice.plugin === undefined ? undefined : here?.opener(notice.plugin);
        const waiting = notice.plugin !== undefined && (here?.waiting ?? []).includes(notice.plugin);
        return (
          <p key={notice.key} className="kw-answer-notice">
            <span>{notice.text}</span>
            {waiting ? (
              <>
                {' · '}
                <button type="button" className="kw-link kw-link-button" disabled>
                  打开
                </button>
                （正在装上）
              </>
            ) : null}
            {open ? (
              <>
                {' · '}
                <button type="button" className="kw-link kw-link-button" onClick={open}>
                  打开
                </button>
              </>
            ) : null}
            {notice.link ? (
              <>
                {' · '}
                <Link className="kw-link" to={notice.link.to}>
                  {notice.link.label}
                </Link>
              </>
            ) : null}
          </p>
        );
      })}
    </div>
  );
}
