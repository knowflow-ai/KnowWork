/**
 * 提问卡片的键盘：官方提问卡片（dsh-client-ui-user-questions 0.2.3-alpha.4，查过最新的 0.3.0-rc.3 也一样）的选项只能
 * Tab 切换，Enter 是提交整组；我们换成官方卡片前用的组件库单选组能上下移动（2026-12-17 用户试用时指出）。
 * 用户要的是列表选择框的手感（12-17 两轮试用后定）：
 * - 每翻到一题，自动停在已选的选项上，没有就第一个，纯填写题停在填写栏（焦点在页面别处、例如右侧编辑文件时不抢）；
 * - 上下键在选项与「输入你的答案」之间移动，只有停着的那一行高亮（样式在 chat.css，同鼠标悬停）；
 * - 左右键前后翻题（官方卡片底部的翻页按钮）；在填写栏里，光标已在最前面按左、已在最后面按右才翻（空的就直接翻），
 *   文字中间照常移动光标；
 * - 单选题 Enter 选当前这一行并进下一题（官方单选选中就翻页）；没翻页的（最后一题、已经选中的）再按官方主按钮
 *   （下一题 / 提交）；
 * - 多选题 Enter 同空格，只勾选、取消当前这一行，不翻页不提交，能接着勾别的；勾完按右键翻题或点主按钮。
 * 选中、翻页、提交都经官方卡片自己的按钮，不改官方组件的行为。
 */

import { questionT } from './wording';

const OPTION = '[data-option-row] [role="radio"], [data-option-row] [role="checkbox"]';

const optionsOf = (card: HTMLElement) =>
  [...card.querySelectorAll<HTMLElement>(OPTION)].filter((item) => !item.hasAttribute('disabled'));

function itemsOf(card: HTMLElement): HTMLElement[] {
  const field = card.querySelector<HTMLElement>('textarea');
  return [...optionsOf(card), ...(field && !field.hasAttribute('disabled') ? [field] : [])];
}

const plain = (event: KeyboardEvent) =>
  !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing;

/** 这一题是哪一页（官方卡片的标题 id 带着页码） */
export const pageOf = (card: HTMLElement) =>
  card.querySelector('section')?.getAttribute('aria-labelledby') ?? '';

/** 停在这一题的已选项上，没有就第一个；焦点在卡片外别处（页面上有别的东西在用）时不抢 */
export function focusDefault(card: HTMLElement, owned: (element: Element) => boolean): void {
  const active = document.activeElement;
  if (active !== null && active !== document.body && !card.contains(active) && !owned(active)) return;
  if (active instanceof HTMLTextAreaElement && card.contains(active)) return;
  const options = optionsOf(card);
  // 没有选项的纯填写题停在填写栏（官方只在第一次进入时自动聚焦它）
  const target =
    options.find((item) => item.getAttribute('aria-checked') === 'true') ??
    options[0] ??
    card.querySelector<HTMLElement>('textarea:not([disabled])');
  target?.focus();
}

/** 上下键：在选项与填写栏之间移动；填写栏里只有光标在最前面时上键才回到选项。处理了交回 true */
export function moveWithin(card: HTMLElement, event: KeyboardEvent): boolean {
  if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || !plain(event)) return false;
  const items = itemsOf(card);
  const active = document.activeElement as HTMLElement | null;
  const at = active ? items.indexOf(active) : -1;
  if (at === -1) {
    const first = optionsOf(card).find((item) => item.getAttribute('aria-checked') === 'true') ?? items[0];
    first?.focus();
    return first !== undefined;
  }
  if (active instanceof HTMLTextAreaElement) {
    const atStart = active.selectionStart === 0 && active.selectionEnd === 0;
    if (event.key === 'ArrowDown' || !atStart) return false;
  }
  const next = items[at + (event.key === 'ArrowDown' ? 1 : -1)];
  if (next === undefined) return false;
  next.focus();
  return true;
}

/** 官方卡片底部的主按钮（下一题 / 提交）：页脚里最后一个按钮 */
const primaryOf = (card: HTMLElement) =>
  [...card.querySelectorAll<HTMLButtonElement>('footer button')].at(-1);

/** Enter 停在选项上：单选选它并进下一题，多选只勾选或取消（见文件头）。处理了交回 true */
export function confirmOption(card: HTMLElement, event: KeyboardEvent): boolean {
  if (event.key !== 'Enter' || !plain(event)) return false;
  const option = document.activeElement as HTMLElement | null;
  if (option === null || !optionsOf(card).includes(option)) return false;
  if (option.getAttribute('role') === 'checkbox') {
    // 按住不放会连着触发，不跟着反复勾选
    if (!event.repeat) option.click();
    return true;
  }
  const page = pageOf(card);
  if (option.getAttribute('aria-checked') !== 'true') option.click();
  // 等官方卡片按新的选择重画完：单选选中就翻页了；没翻页的再按主按钮
  setTimeout(() => {
    if (pageOf(card) === page) primaryOf(card)?.click();
  }, 0);
  return true;
}

/** 左右键：前后翻题，按官方卡片底部的翻页按钮（‹ ›）；填写栏里不管。处理了交回 true */
export function turnPage(card: HTMLElement, event: KeyboardEvent): boolean {
  if ((event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') || !plain(event)) return false;
  const active = document.activeElement;
  if (active instanceof HTMLInputElement) return false;
  if (active instanceof HTMLTextAreaElement) {
    const { selectionStart, selectionEnd, value } = active;
    if (selectionStart !== selectionEnd) return false;
    if (event.key === 'ArrowLeft' ? selectionStart !== 0 : selectionEnd !== value.length) return false;
  }
  const label = questionT(event.key === 'ArrowLeft' ? 'nav.prev' : 'nav.next');
  const button = [...card.querySelectorAll<HTMLButtonElement>('footer button')].find(
    (item) => item.getAttribute('aria-label') === label,
  );
  if (button === undefined || button.disabled) return false;
  button.click();
  return true;
}
