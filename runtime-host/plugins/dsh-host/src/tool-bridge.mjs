/**
 * 工具桥：把业务服务的工具接进 DSH 会话。
 *
 * - 会话打开时（官方 `agent/created`，串行且会等待监听者），用业务服务签发的短期令牌（受众 tools）拉取本会话可用的
 *   工具描述，做成官方工具定义，放进提供方登记表（session-tools.mjs，宿主插件这一层 `ctx.tools.include` 一次），再按智能体
 *   给（照官方 DSH 0.2.3-alpha.3 的按智能体提供工具，@deepseek-ai/dsh-tools 的 AgentToolRegistry）。工具对智能体是继承来的，
 *   回答方式、技能锁、会话策略都用官方 `restrict` 管（answer-mode、skill-unlock、tool-deny），和官方插件的工具一个规矩；
 *   一段会话的工具只给这段会话的智能体，不会出现在别的会话里。
 * - 子 Agent 按会话头 parentSession 找到根会话，给它根会话的同一份定义，执行时带根会话的令牌；幂等键里的会话是实际发起
 *   调用的子会话。
 * - 是否审批看业务服务给的 `approval`（与风险等级分开）：`ask` 的工具在官方 `tools/pre-execute`
 *   返回 ask，由官方审批服务 `dsh-user-approval` 转给审批应答者（approval-broker）；`never` 直接放行。
 *   沙箱里的命令与文件工具是 never（隔离由容器负责），风险等级仍按真实值给审计与展示。
 * - 业务服务声明 `concurrent` 的工具（只读、无状态，例如知识检索）照官方写法声明 `isConcurrencySafe`：
 *   模型一步里发了几个这样的调用，官方循环同时执行（默认最多 10 个）；不声明的照旧一个一个来。
 * - 工具的 `guidance`（使用规则）用官方 `systemPrompt.section` 注册到该 agent 的作用域层；文本在每次组装时按该 agent
 *   此刻看得到的业务工具求值（被收窄掉的、没加载的不算），同一条规则只写一次。官方按智能体提供的工具不替提供方渲染
 *   定义上的 `guidance`，由提供方按自己的登记表算（同官方网页搜索、计划模式）。
 * - 执行时回调 `POST /internal/extensions/tools/execute`，业务服务按令牌重新判定可用性，
 *   查或建动作回执后执行。同一调用重复执行时业务服务返回第一次的结果，不重复执行。
 *
 * - 被本会话某个技能认领的专业工具照常给，由 skill-unlock 收窄到模型加载了认领它的技能。
 * - 管理员开了「按需加载」的 MCP 服务，它的工具先不给：系统提示里列名字，模型用该服务的加载器加进自己的工具清单
 *   （照官方 dsh-mcp-client 的按需加载，见 mcp-on-demand），加载了才给这个智能体。
 * - 会话策略 deny 里的业务工具不给（tool-deny 也会收窄掉）；deny 里既不是宿主工具也不是本会话业务工具的名字，
 *   忽略并记一条宿主日志。
 *
 * 拉取失败、描述不合法、与宿主工具重名时，会话打开失败（失败关闭），不会带着残缺的工具清单运行。
 */

import { allowedInMode, refreshModeMask } from './answer-mode.mjs'
import { BridgeError, createBridgeClient } from './tool-bridge-client.mjs'
import { attachCatalogs, groupOnDemand, loaderNameOf, loaderOf, onDemandServerOf } from './mcp-on-demand.mjs'
import { SessionToolRegistry } from './session-tools.mjs'
import { ensureCatalog, lockedTools } from './skill-catalog.mjs'
import { lockTools } from './skill-unlock.mjs'
import { onSessionDropped, resolveRootSession } from './state.mjs'
import { denyOf, isDenied, unknownDenied } from './tool-deny.mjs'

export const name = 'knowwork-tool-bridge'

export const inject = ['agents', 'tools', 'systemPrompt']

const DEFAULT_EXECUTE_TIMEOUT_MS = 300_000
const RISK_LABEL = { read: '只读', write: '写入', dangerous: '高风险' }
const GUIDANCE_SECTION = 'knowwork:tool-guidance'
/** 工具的规范输出：给模型的文本，加业务服务另交的界面卡片（可选；形状由业务服务校验，这里只认是对象）。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' }, presentation: { type: 'object' } },
  required: ['text'],
  additionalProperties: false,
}

function isCard(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {import('@deepseek-ai/cordis').Context} ctx @param {{ baseUrl?: string, executeTimeoutMs?: number }} [config] */
export function apply(ctx, config) {
  const baseUrl = config?.baseUrl ?? process.env.KNOWWORK_TOOLS_BASE_URL ?? 'http://127.0.0.1:8001/internal/extensions/tools'
  const executeTimeoutMs = config?.executeTimeoutMs ?? Number(process.env.KNOWWORK_TOOLS_TIMEOUT_MS ?? DEFAULT_EXECUTE_TIMEOUT_MS)
  if (!Number.isInteger(executeTimeoutMs) || executeTimeoutMs <= 0) {
    throw new Error(`knowwork-tool-bridge: executeTimeoutMs 必须是正整数毫秒，当前为 ${executeTimeoutMs}`)
  }
  const client = createBridgeClient({ baseUrl })
  const log = ctx.logger
  /** 工具桥注册的定义对象 → 描述。用对象身份判断一次调用是不是业务工具，不按名字猜。 */
  const owned = new WeakMap()

  function definitionOf(tool) {
    const definition = {
      // 在宿主进程里经业务服务执行，不碰会话沙箱（官方 ToolDefinition.environment 的说法）
      host: 'independent',
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      // 官方输出声明：render 是给模型的那份，presentationMeta 是只给界面的卡片（业务服务按 tools/presentation.py 的协议给），
      // 落在 tool/result 的 meta 上、不进模型上下文。没有卡片时给 null：官方要求它必须返回 JSON
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: value.text }],
        presentationMeta: (_args, value) => value.presentation ?? null,
      },
      ...(tool.concurrent ? { isConcurrencySafe: () => true } : {}),
      // 时限照官方的写法声明在工具上，由官方超时策略（dsh-tool-call-timeout-policy）按它取消、给模型统一的超时报错；
      // 工具这边只认 exec.signal，不另起计时
      timeoutMs: executeTimeoutMs,
      async execute(args, exec) {
        // 不带智能体的调用会走到提供方的代表定义（见 session-tools.mjs），业务工具一定要在对话里调
        if (exec.agent === undefined) throw new Error(`${tool.name} 只能在对话里调用`)
        const root = resolveRootSession(exec.agent.session)
        if (root?.toolAccess === undefined) throw new Error('会话已释放，工具不可用')
        const result = await client.execute(root.toolAccess.token, {
          toolName: tool.name,
          args,
          agentSessionId: String(exec.agent.session.id),
          callId: String(exec.callId),
          // 这一步的回答方式：工具按它区分自己的行为（例如 show_result 只在智能体里收模型直接交的数据），能不能用不靠它
          answerMode: root.answerMode ?? 'agent',
          signal: exec.signal,
        })
        if (result.status !== 'succeeded') throw new Error(result.content)
        // 业务服务截过（超过它的上限，或没地方放全文时只回预览）就写明只是前面一部分；没截的大结果交给官方溢出策略
        const text = result.truncated ? `${result.content}\n[结果太长，这里只有前面一部分]` : result.content
        return isCard(result.presentation) ? { text, presentation: result.presentation } : { text }
      },
    }
    owned.set(definition, tool)
    return definition
  }

  /** 业务工具的提供方登记表：宿主插件这一层包含一次，插件卸载时官方随之撤掉 */
  const registry = new SessionToolRegistry()
  ctx.tools.include(registry)
  ctx.effect(() => onSessionDropped(sessionId => registry.forget(sessionId)))
  /** 智能体 → 它用按需加载器加过的工具名（同官方：只算这个智能体的，子 Agent 与恢复的会话从空的开始） */
  const loadedBy = new WeakMap()

  /**
   * 根会话拉到工具后，做好这段会话的全部定义（含按需服务的加载器）登记进提供方。被会话策略禁用的也登记（不给智能体）：
   * 回答方式的放行名单按这段会话的全部业务工具算，名字官方得认得，不然 restrict 报「不认识的工具」、会话开不了。
   * 被技能认领的不进按需目录（等技能加载了直接用，同原来）；加载器记在 root.bridgeLoaders，带它所在服务的工具声明过的
   * 回答方式，回答方式的收窄名单要用。
   */
  function defineSession(root, owners) {
    const all = root.bridgeTools ?? []
    const usable = all.filter(tool => !isDenied(root, tool.name))
    const groups = groupOnDemand(usable.filter(tool => !owners.has(tool.name)), log)
    const onDemand = new Set([...groups.values()].flat().map(tool => tool.name))
    const offeredOf = server => (groups.get(server) ?? []).filter(tool => allowedInMode(root, tool))
    const loaders = [...groups.keys()].map(server => ({
      server,
      name: loaderNameOf(server),
      answerModes: [...new Set(groups.get(server).flatMap(tool => tool.answerModes ?? ['agent']))],
    }))
    root.bridgeLoaders = loaders.map(({ name, answerModes }) => ({ name, answerModes }))
    root.bridgeSetup = { usable, groups, onDemand, offeredOf }
    registry.define(root.id, [
      ...all.map(definitionOf),
      ...loaders.map(({ server, name }) => {
        const loader = loaderOf(server, () => offeredOf(server), (agent, names) => load(agent, names))
        owned.set(loader, { name, approval: 'never' })  // 加载器也是我们给的：不审批，也不算宿主的工具
        return loader
      }),
    ])
  }

  /** 给一个智能体它此刻该看到的业务工具：这段会话没被禁用的工具（按需的只给加载过的）加按需服务的加载器 */
  function offer(agent) {
    const root = resolveRootSession(agent.session)
    const definitions = root === undefined ? undefined : registry.definitionsOf(root.id)
    if (definitions === undefined || root.bridgeSetup === undefined) return
    const loaded = loadedBy.get(agent) ?? new Set()
    const { onDemand } = root.bridgeSetup
    registry.offer(agent, [...definitions.values()].filter(definition => !isDenied(root, definition.name)
      && (!onDemand.has(definition.name) || loaded.has(definition.name))))
  }

  /** 按需加载器加工具：记到这个智能体名下，重新给它 */
  function load(agent, names) {
    const loaded = loadedBy.get(agent) ?? new Set()
    loadedBy.set(agent, loaded)
    const present = names.filter(name => loaded.has(name))
    const added = names.filter(name => !loaded.has(name))
    for (const name of added) loaded.add(name)
    if (added.length > 0) offer(agent)
    return { added, present }
  }

  ctx.on('agent/created', async ({ agent }) => {
    const root = resolveRootSession(agent.session)
    if (root === undefined) return
    // 被技能认领的专业工具收窄到模型加载了认领它的技能（skill-unlock，技能提供方也会调，幂等）
    const owners = lockedTools(await ensureCatalog(root))
    lockTools(agent, owners)
    const isRoot = root.id === String(agent.session.id)
    if (isRoot) {
      root.bridgeTools = root.toolAccess === undefined ? [] : await fetchTools(root)
      reportUnknownDenied(root)
      defineSession(root, owners)
    }
    offer(agent)
    // 业务工具登记好了，回答方式按它们重新收一次（回答方式先于工具桥跑时还不知道有哪些业务工具）
    if (isRoot) refreshModeMask(agent)
    const setup = root.bridgeSetup
    if (setup !== undefined) attachCatalogs(agent, setup.groups, setup.offeredOf, name => visibleTo(agent, name))
    registerGuidance(agent, root.bridgeTools ?? [])
  })

  /** 名字对这个智能体是否可见且是我们给的（收窄掉的读起来就是没有，同官方） */
  function visibleTo(agent, name) {
    try {
      return owned.has(ctx.tools.get(name, agent))
    } catch {
      return false
    }
  }

  /** 该 agent 此刻看得到的业务工具的使用规则，去重后按工具顺序拼接 */
  function guidanceFor(agent, tools) {
    const root = resolveRootSession(agent.session)
    const visible = tools.filter(t => t.guidance !== undefined && visibleTo(agent, t.name))
    const notes = root?.toolNotes === undefined ? [] : [root.toolNotes]
    return [...new Set(visible.map(t => t.guidance)), ...notes].join('\n\n')
  }

  function registerGuidance(agent, tools) {
    const prompt = agent.ctx.systemPrompt
    const root = resolveRootSession(agent.session)
    if (prompt === undefined || (!tools.some(t => t.guidance !== undefined) && root?.toolNotes === undefined)) return
    prompt.section({
      name: GUIDANCE_SECTION,
      order: prompt.getSectionOrder('TOOLS_SDK'),
      interpolate: false,
      text: () => guidanceFor(agent, tools),
    })
  }

  /** 宿主（官方插件、我们的插件）有没有这个工具：不带作用域查，提供方登记表里的业务工具不算 */
  function hostOffers(name) {
    try {
      const found = ctx.tools.get(name)
      return found !== undefined && !owned.has(found)
    } catch {
      return true  // 同名几份（宿主的和业务的撞了）也算宿主有
    }
  }

  function reportUnknownDenied(root) {
    const business = new Set(root.bridgeTools.map(t => t.name))
    const unknown = unknownDenied(denyOf(root), hostOffers, business)
    if (unknown.length > 0) log.warn('session %s policy denies unknown tools, ignored: %s', root.id, unknown.join(', '))
  }

  async function fetchTools(root) {
    let tools
    try {
      const listed = await client.list(root.toolAccess.token)
      tools = listed.tools
      root.toolNotes = listed.notes  // 例如「这些服务用户还没连接」，和使用规则一起写进系统提示
    } catch (error) {
      const reason = error instanceof BridgeError ? error.message : '拉取失败'
      throw new Error(`knowwork-tool-bridge: 会话 ${root.id} 拉取业务工具失败：${reason}`)
    }
    // 业务工具（含按需服务的加载器）不许和宿主的工具同名：同一层同名两份官方当组合冲突，也不让它顶替 subagent 一类的内置工具
    const loaders = [...new Set(tools.map(onDemandServerOf).filter(server => server !== undefined))].map(loaderNameOf)
    const clash = [...tools.map(t => t.name), ...loaders].find(hostOffers)
    if (clash !== undefined) throw new Error(`knowwork-tool-bridge: 业务工具 ${clash} 与宿主内置工具重名`)
    return tools
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow' || exec.agent === undefined) return decision
    // 这次调用解析到的定义（官方 alpha.3 起执行记录带着，不用按名字再查一遍）
    const tool = owned.get(exec.definition)
    if (tool === undefined || tool.approval === 'never') return decision
    // 授权只能满足工具本身的询问。外层官方 Auto 仍可把该调用转交人工。
    if (await resolveRootSession(exec.agent.session)?.reviewGrant?.(exec)) return decision
    return { kind: 'ask', reason: `${RISK_LABEL[tool.risk]}操作「${tool.name}」需要确认` }
  })
}
