/**
 * 插件用程序发起的提问（官方 `ctx.userQuestions.ask`，不经 ask_user_question 工具）：没有工具调用可认，官方也不记日志，只交给它
 * 自己的网页。桌面端的官方网页用户看不到，不接的话会一直等到超时——例如电脑操作（dsh-cua）问「允许操作这个应用吗」。
 *
 * 这里把题目整理成给人看的中文，并把回答换回发起方认的选项值：
 * - 固定审批（intent.kind 是 approval）：题面、说明用发起方自带的中文，选项值是英文（发起方按它判断），显示成中文；
 * - 官方写死的英文告知（电脑操作第一次用的那条）：按题目编号换成中文，照官方词典的意思、按我们界面里的位置写；
 * - 别的原样显示。
 * 问和答各记一条我们自己的会话日志（question/asked、question/settled），业务服务据此出同一种提问卡片。
 */

import { randomUUID } from 'node:crypto'

export const ASKED = 'question/asked'
export const SETTLED = 'question/settled'

const APPROVAL_LABELS = { approve: '允许', session: '本会话允许', reject: '拒绝', rememberApprove: '始终允许', rememberReject: '始终拒绝' }
const NOTICES = {
  'cua-first-use': {
    question: '智能体现在可以操作这台电脑上的应用',
    detail: '每个应用第一次使用前都会先问你。操作尽量在后台进行，不抢你的鼠标和键盘；在对话里点「停止」会停下所有操作。'
      + '在 Mac 上需要先在「系统设置 → 隐私与安全性」里允许「辅助功能」和「屏幕录制」。',
    options: ['知道了'],
  },
}

const zhOf = text => text?.zh ?? text?.en

/** 一道题给人看的样子，和「显示的选项 → 发起方认的选项值」 */
function localize(item) {
  const options = item.options ?? []
  const notice = NOTICES[item.id]
  const intent = item.intent?.kind === 'approval' ? item.intent : undefined
  const names = new Map(intent === undefined ? [] : [
    // 能选「始终」的，普通那一档只管这段对话，写明白
    [intent.approve, zhOf(intent.display?.approve) ?? (intent.remember === undefined ? APPROVAL_LABELS.approve : APPROVAL_LABELS.session)],
    [intent.reject, APPROVAL_LABELS.reject],
    ...(intent.remember === undefined ? [] : [
      [intent.remember.approve, APPROVAL_LABELS.rememberApprove],
      [intent.remember.reject, APPROVAL_LABELS.rememberReject],
    ]),
  ])
  const shown = options.map((option, index) => ({ ...option, label: notice?.options[index] ?? names.get(option.label) ?? option.label }))
  const subject = intent?.subject?.name
  const question = notice?.question ?? zhOf(intent?.display?.question) ?? item.question
  const detail = notice?.detail ?? zhOf(intent?.display?.detail) ?? item.detail
  return {
    values: new Map(shown.map((option, index) => [option.label, options[index].label])),
    item: {
      id: item.id,
      question: subject === undefined ? question : `${subject}：${question}`,
      ...(item.header === undefined ? {} : { header: item.header }),
      ...(detail === undefined ? {} : { detail }),
      ...(options.length === 0 ? {} : { options: shown }),
      ...(item.multiSelect === true ? { multiSelect: true } : {}),
    },
  }
}

/** 这批题接不接：计划评审（官方计划模式）有自己的流程，不在这里 */
export const isProgramQuestion = questions => Array.isArray(questions) && questions.length > 0
  && questions.every(item => item?.intent?.kind !== 'plan-review')

/** 一次程序化提问：我们给的编号、给人看的题目，和把回答换回发起方认的样子 */
export function programQuestion(questions) {
  const localized = questions.map(localize)
  const values = new Map(localized.map(({ item, values: known }) => [item.id, known]))
  return {
    id: `ask_${randomUUID()}`,
    questions: localized.map(({ item }) => item),
    original: answer => ({
      ...answer,
      answers: answer.answers.map(item => ({
        ...item, selected: item.selected.map(label => values.get(item.id)?.get(label) ?? label),
      })),
    }),
  }
}
