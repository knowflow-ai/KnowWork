/**
 * 提问、审批卡片的文案：用官方包自己的中文词典（回落官方公共词典），改几处我们的说法。
 */
import { zh as approvalZh } from '@deepseek-ai/dsh-client-ui-approval/src/client/locales.ts';
import { zh as questionZh } from '@deepseek-ai/dsh-client-ui-user-questions/src/client/locales.ts';
import { translator } from '../../../official/locale';

/** 官方说「可从工具调用重新打开」，我们是在对话里那次提问的「等待你回答」行上重新打开 */
export const questionT = translator(questionZh as Record<string, string>, {
  'nav.close': '收起问题面板，可在对话里重新打开',
});

/** 我们记住的只有「允许」、只到这段对话，照官方「记住我的选择」会让人以为拒绝也记、而且是永久的 */
export const approvalT = translator(approvalZh as Record<string, string>, {
  rememberChoice: '允许后，本对话内不再询问同类操作',
});
