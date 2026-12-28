/**
 * 发给模型的运行时上下文（排在提问之后的那条消息）里写本轮的语言规则。
 *
 * 语言：语言由业务服务判定并随消息下发，宿主不猜；规则只写在这一处，
 * 管的是给用户看的文字（调工具前的说明、提问、回答），不管模型思考——思考原文不展示给用户。
 * 放在提问之后而不是系统提示里：Qwen 等模型的对话模板会在系统提示后拼一段英文的工具调用说明，
 * 系统提示里的语言规则在要调工具的回合压不住。子 Agent 跟随根会话的语言。
 *
 * 在每个 agent 作用域里登记：官方 dsh-system-prompt 组装后的 refreshContext 按「作用域优先」取文本；
 * 停用了可选运行时上下文，所以登记为必需。
 *
 * 对话界面能画 mermaid 示意图这件事不写进系统提示（2026-11-09 改）：原来这里常驻一段，问数的结果卡片已经有图，
 * 模型又在正文里用 mermaid 的 xychart 画一遍。现在写在自带技能 diagram 里（plugins/dsh-host/skills/diagram），
 * 要画示意图时才加载；问数、快速问答不放行技能工具，自然没有这个能力。
 */

import { resolveRootSession } from './state.mjs'

export const name = 'knowwork-prompt-context'
export const inject = ['agents', 'systemPrompt']

const LANGUAGE = 'knowwork:language'

const LANGUAGE_RULES = {
  // 思考也列上：页面边想边显示思考（2026-11-10 起），不写的话 Qwen 这类模型常用英文想
  zh: '语言要求：所有给用户看的文字都用简体中文，包括思考过程（会显示给用户）、调用工具前的说明、重试的原因、'
    + '向用户的提问和最终回答；用户明确要求其他语言时照办。工具参数、代码与文件名保持原样。',
  en: 'Language: write all user-facing text in English, including your reasoning (it is shown to the user), '
    + 'notes before tool calls, retry explanations, questions to the user and the final answer. '
    + 'Follow an explicit request for another language. Tool arguments, code and file names stay as they are.',
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    const prompt = agent.ctx.systemPrompt
    if (prompt === undefined) return
    prompt.context({
      name: LANGUAGE,
      order: prompt.getContextOrder('WORKING_DIRECTORY'),
      required: true,
      interpolate: false,
      text: () => LANGUAGE_RULES[resolveRootSession(agent.session)?.language] ?? '',
    })
  })
}
