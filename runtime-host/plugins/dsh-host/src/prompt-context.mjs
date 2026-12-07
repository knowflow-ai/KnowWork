/**
 * 发给模型的运行时上下文（排在提问之后的那条消息）：写本轮的语言规则；服务端宿主上还去掉工作目录与官方执行环境的当前主机。
 *
 * 工作目录（只在配置了 hideWorkingDirectory 时）：官方工作目录服务每轮追加「Current working directory: <宿主机路径>」。
 * 服务端宿主上那是宿主机的路径，对模型无用，还泄露服务器路径；服务本身不能停用（技能目录、子 Agent 都依赖它），只能让这段变空，
 * 空的上下文渲染时被丢掉。用户设备上的本机宿主照官方留着：那就是用户选的工作文件夹。
 *
 * 语言：语言由业务服务判定并随消息下发，宿主不猜；规则只写在这一处，
 * 管的是给用户看的文字（调工具前的说明、提问、回答），不管模型思考——思考原文不展示给用户。
 * 放在提问之后而不是系统提示里：Qwen 等模型的对话模板会在系统提示后拼一段英文的工具调用说明，
 * 系统提示里的语言规则在要调工具的回合压不住。子 Agent 跟随根会话的语言。
 *
 * 两处都要做（官方 dsh-system-prompt 的行为）：
 * 1. 每个 agent 作用域里登记上下文：组装后的 refreshContext 会按「作用域优先」重新取文本，
 *    还会补回缺失的必需上下文；停用了可选运行时上下文，所以登记为必需；
 * 2. 在 `system-prompt/assemble` 钩子里把工作目录服务补上的文本清空：它以 prepend 挂在最外层、在 next()
 *    之后写回文本；本插件晚于官方插件加载，同样 prepend 就排在更外层，拿到它写好的结果再清空。
 *
 * 对话界面能画 mermaid 示意图这件事不写进系统提示（2026-11-09 改）：原来这里常驻一段，问数的结果卡片已经有图，
 * 模型又在正文里用 mermaid 的 xychart 画一遍。现在写在自带技能 diagram 里（plugins/dsh-host/skills/diagram），
 * 要画示意图时才加载；问数、快速问答不放行技能工具，自然没有这个能力。
 */

import { resolveRootSession } from './state.mjs'

export const name = 'knowwork-prompt-context'
export const inject = ['agents', 'systemPrompt']

// 服务端宿主上清空的两段：官方工作目录（宿主机路径）、官方执行环境的当前主机（「工具调用在本机执行」或「在某主机执行」：
// 两条路的路径都是 /sessions/<会话>，模型不用知道这次走哪条，说「本机」反而误导，见 session-environment.mjs）
const SILENCED = new Set(['working-directory:current', 'tool-environment:current'])
const LANGUAGE = 'knowwork:language'

const LANGUAGE_RULES = {
  // 思考也列上：页面边想边显示思考（2026-11-10 起），不写的话 Qwen 这类模型常用英文想
  zh: '语言要求：所有给用户看的文字都用简体中文，包括思考过程（会显示给用户）、调用工具前的说明、重试的原因、'
    + '向用户的提问和最终回答；用户明确要求其他语言时照办。工具参数、代码与文件名保持原样。',
  en: 'Language: write all user-facing text in English, including your reasoning (it is shown to the user), '
    + 'notes before tool calls, retry explanations, questions to the user and the final answer. '
    + 'Follow an explicit request for another language. Tool arguments, code and file names stay as they are.',
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ hideWorkingDirectory?: boolean }} [config]
 */
export function apply(ctx, config = {}) {
  const hide = config?.hideWorkingDirectory === true
  ctx.on('agent/created', ({ agent }) => {
    const prompt = agent.ctx.systemPrompt
    if (prompt === undefined) return
    const order = prompt.getContextOrder('WORKING_DIRECTORY')
    if (hide) {
      for (const silenced of SILENCED) {
        prompt.context({ name: silenced, order, required: true, interpolate: false, text: () => '' })
      }
    }
    prompt.context({
      name: LANGUAGE,
      order,
      required: true,
      interpolate: false,
      text: () => LANGUAGE_RULES[resolveRootSession(agent.session)?.language] ?? '',
    })
  })

  if (!hide) return
  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembly = await next()
    return {
      ...assembly,
      contexts: assembly.contexts.map(entry => (SILENCED.has(entry.name) ? { ...entry, text: '' } : entry)),
    }
  }, { prepend: true })
}
