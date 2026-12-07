/**
 * 界面调插件的操作（方案 tech-design-user-plugins §5.2）：插件界面在页面的沙箱 iframe 里经 MCP Apps 的 tools/call 调本插件
 * 登记的工具，页面交业务服务（云端对话）或桌面端主进程（本机对话），核对过「插件对这个人生效、工具在插件清单里」后送到这里。
 *
 * 用官方执行器执行（ctx.tools.execute）：参数校验、执行前钩子都照官方走；不带 log，不写进对话记录。执行时打上「界面发起」的
 * 标记（ui-calls.mjs），只给界面的操作（plugin-app-only.mjs）只认这个标记放行。
 *
 * 两种入口：
 * - call：整台宿主范围（桌面端本机宿主，插件按包装在全局）。先核对插件在这个宿主里激活了（官方插件清单）、工具确实登记了；
 *   工具是不是这个插件自己登记的，官方工具登记表不记，本机宿主里插件代码本来就以用户身份运行，借清单调别的工具不会多出能力。
 * - callIn：按对话（服务端共享宿主；桌面端本机对话也走这里，两端一致）。空间插件按会话装在官方预设里（uploaded-plugins.mjs），
 *   不在全局登记表里：带这段对话的智能体执行（官方 ToolBatchInput.agent：作用域里的工具，一轮之外也行），工具在不在按这段会话
 *   看到的查（官方 tools.get(名字, 智能体)），没装这个插件的会话调不到。工具里拿得到 exec.agent，能用这段对话的知识库、
 *   MCP、派子智能体，和智能体在对话里调它时一样（不在模型的某一步里，不带 toolStep：官方 DSH 0.2.3-alpha.3 起按智能体
 *   此刻看得到的工具执行，不用再先算一份工具集）。配置档里插件只给界面的操作
 *   对智能体收窄掉了，这段会话看不到：这种不带智能体执行，调用者照这段对话设上（插件数据照样按人存）。
 *
 * 返回 MCP 的 CallToolResult：content 是文字块，isError；成功且值是对象时另给 structuredContent。
 */

import { randomUUID } from 'node:crypto'
import { readPluginInventory } from '@deepseek-ai/dsh-host-plugin-inventory'
import { HostError, requireString } from './intake.mjs'
import { runAsCallerOf } from './multi-user/caller.mjs'
import { isAppOnly } from './plugin-app-only.mjs'
import { getSession } from './state.mjs'
import { asUiCall } from './ui-calls.mjs'

const TIMEOUT_MS = 120_000
const MAX_ARGUMENT_BYTES = 256 * 1024

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)

export function createPluginTools(ctx) {
  /** 插件包（或它的子路径模块）在这个宿主里激活了没有 */
  async function active(plugin) {
    const { entries } = await readPluginInventory(ctx, (specifier, parentURL) => ctx.get('pluginPackages')?.metaOf(specifier, parentURL))
    return entries.some(entry => (entry.moduleName === plugin || entry.moduleName.startsWith(`${plugin}/`))
      && entry.fiberPhase === 'active')
  }

  function requestOf(body) {
    const plugin = requireString(body.plugin, 'plugin')
    const tool = requireString(body.tool, 'tool')
    const args = body.arguments ?? {}
    if (!isRecord(args)) throw new HostError(400, 'invalid_request', 'arguments 要是一个对象')
    const raw = JSON.stringify(args)
    if (Buffer.byteLength(raw) > MAX_ARGUMENT_BYTES) throw new HostError(413, 'invalid_request', '参数太大')
    return { plugin, tool, raw }
  }

  /** 整台宿主范围：插件装在整个宿主里（本机宿主） */
  async function call(body) {
    const { plugin, tool, raw } = requestOf(body)
    if (!(await active(plugin))) throw new HostError(404, 'plugin_unavailable', `插件 ${plugin} 没有在这里运行`)
    const tools = ctx.get('tools')
    if (tools?.get(tool) === undefined) throw new HostError(404, 'tool_unavailable', `插件没有登记 ${tool}`)
    return execute(tools, tool, raw)
  }

  /** 按对话：带这段会话的智能体执行（共享宿主）；配置档里插件只给界面的操作不带智能体、以这段对话的调用者执行 */
  async function callIn(agent, body) {
    const { plugin, tool, raw } = requestOf(body)
    const tools = ctx.get('tools')
    if (tools?.get(tool, agent) !== undefined) return execute(tools, tool, raw, agent)
    if (isAppOnly(tool) && tools?.get(tool) !== undefined && (await active(plugin))) {
      return runAsCallerOf(agent, () => execute(tools, tool, raw))
    }
    // 快速问答、扩展的回答方式会把插件的工具收掉（answer-mode 的收窄，DSH 0.2.3-alpha.3 起预设里的工具也管得到），
    // 界面调用跟着这段对话的智能体走，同样用不了：说清楚换回智能体，别让人以为插件没装上
    const mode = getSession(String(agent.session.id))?.answerMode ?? 'agent'
    throw new HostError(404, 'tool_unavailable', mode === 'agent'
      ? `这段对话里没有 ${tool}`
      : `当前回答方式下用不了插件的操作 ${tool}：切到智能体模式再试`)
  }

  async function execute(tools, tool, raw, agent) {
    const batch = await asUiCall(() => tools.execute({
      calls: [{ type: 'tool-call', id: `ui_${randomUUID()}`, name: tool, arguments: raw }],
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...agent === undefined ? {} : { agent },
    }))
    const result = batch.results[0]?.result
    if (result === undefined) throw new HostError(502, 'tool_failed', '工具没有返回结果')
    const content = (result.content ?? []).filter(block => block.type === 'text').map(block => ({ type: 'text', text: block.text }))
    return {
      content,
      isError: result.isError === true,
      ...(!result.isError && isRecord(result.value) ? { structuredContent: result.value } : {}),
    }
  }

  return { call, callIn }
}
