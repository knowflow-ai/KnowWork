/** 提问卡片的显示文字：推荐标记与回答摘要。 */
import type { QuestionAnswerView } from '../events/types';

// 官方约定推荐选项的标签末尾加「(Recommended)」；中文模型可能写成「（推荐）」。
// 认法照官方页面（dsh-client-ui-user-questions 0.2.3-alpha.4 的 parseRecommendedLabel）：括号要成对
const RECOMMENDED = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i;

/** 选项标签去掉推荐标记后显示（去掉后什么都不剩时照原样显示）。 */
export function displayLabel(label: string): { readonly text: string; readonly recommended: boolean } {
  const match = RECOMMENDED.exec(label);
  return match
    ? { text: label.slice(0, match.index) || label, recommended: true }
    : { text: label, recommended: false };
}

/**
 * 选中的选项交给模型的值：去掉推荐标记（DSH 0.2.3-alpha.4 起官方页面这样交，见 dsh-client-ui-user-questions 的
 * submittedLabel）；去掉后和这题别的选项重名时用原标签，免得两个选项交成同一个值。
 */
export function submittedLabel(options: readonly { readonly label: string }[], label: string): string {
  const { text } = displayLabel(label);
  return options.some((option) => option.label === text) ? label : text;
}

/** 跳过的题（官方约定：选项、文字都空）的回答摘要 */
export const SKIPPED = '（跳过）';

/** 一题的回答写成一句话：选项（去掉推荐标记）与文字用顿号连起来。 */
export function answerText(answer?: QuestionAnswerView): string {
  if (!answer) return '';
  const parts = [...answer.selected.map((label) => displayLabel(label).text), answer.custom ?? ''].filter(
    Boolean,
  );
  return parts.length > 0 ? parts.join('、') : SKIPPED;
}
