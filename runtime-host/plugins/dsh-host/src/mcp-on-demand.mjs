/**
 * MCP 工具按需加载：管理员给某个 MCP 服务开了「按需加载」，它的工具不随每次请求发给模型，系统提示里只列名字和描述的
 * 第一行，模型用 `mcp__<服务名>__load_tools` 把要用的加进自己的工具清单，工具多、描述长的服务因此不常驻上下文。
 *
 * 照官方 @deepseek-ai/dsh-mcp-client 0.2.3-alpha.3 的按需加载（`toolLoading: on-demand`；src/tool-loading.ts 的
 * McpToolLoader）：加载器的名字、说明与参数，目录段的名字、位置、标题与写法，
 * 描述截到 160 字，加载结果与报错的文字，都照官方。官方的只管它自己连的 MCP 服务；我们的 MCP 连接与凭据在业务服务
 * （DSH 里不放密钥），工具经工具桥进来，所以在工具桥这边照它的形态做一份：哪些工具按需、属于哪个服务，由业务服务在
 * 工具清单里标（`onDemand.server`）。
 *
 * 和官方一样：加载的工具只给调用方 Agent；子 Agent、宿主重启后恢复的会话开始时都没有已加载的工具；
 * 服务自己叫 load_tools 的工具不列进目录、记一条警告。
 * 我们多的几条（工具桥本来的规矩）：被会话策略 deny 的、被技能认领的（等技能加载了再给，见 skill-unlock）不进目录；
 * 目录与加载器按这一步的回答方式筛（answer-mode 的收窄名单带上加载器：服务里有这种方式能用的工具才放行）。
 */

import { truncateWithoutSplittingSurrogatePair } from '@deepseek-ai/dsh-output-retention'

/** 加载器在服务的 `mcp__<服务名>__` 命名空间里的原名（官方 LOADER_RAW_NAME） */
export const LOADER_RAW_NAME = 'load_tools'
/** 目录里每个工具描述最多多少字（官方 catalogDescriptionMaxLength 的默认值） */
const DESCRIPTION_MAX_LENGTH = 160
/** 某个服务的加载器对模型的名字（同官方 publicToolName(serverName, 'load_tools')；服务名已在 tool-bridge-client 校验过、
 *  不含下划线，直接拼就是官方规范化后的名字） */
export const loaderNameOf = server => `mcp__${server}__${LOADER_RAW_NAME}`

/** 工具清单里一个工具是不是按需加载的，是的话属于哪个服务（标记已在 tool-bridge-client 校验过） */
export const onDemandServerOf = tool => tool.onDemand?.server

/**
 * 把按需加载的工具按服务分组。名字和该服务的加载器撞上的（服务自己有个 load_tools）不进目录，记一条警告（同官方）。
 * @returns {Map<string, object[]>} 服务名 → 它的按需工具
 */
export function groupOnDemand(tools, log) {
  const groups = new Map()
  for (const tool of tools) {
    const server = onDemandServerOf(tool)
    if (server === undefined) continue
    if (tool.name === loaderNameOf(server)) {
      log.warn('MCP server %s offers its own %s tool; it is left out of the on-demand catalog', server, LOADER_RAW_NAME)
      continue
    }
    groups.set(server, [...(groups.get(server) ?? []), tool])
  }
  return groups
}

/**
 * 一个按需服务的加载器（每段会话每个服务一份，由工具桥登记进提供方登记表 session-tools.mjs）。
 * 和官方一样只给调用它的智能体加载：模型调了它，工具桥把这几个工具 offer 给这个智能体，下一步起看得到；子智能体、
 * 宿主重启后恢复的会话开始时都没有已加载的工具。和官方不同的一点：官方把加载的工具注册进智能体自己那一层，我们由提供方
 * 按智能体给（工具算继承来的），回答方式的收窄才管得到它们（切到快速问答时已加载的照样收掉）。
 * @param {string} server
 * @param {() => object[]} offered 这一步能加载的工具描述（已按回答方式筛过）
 * @param {(agent: object, names: string[]) => { added: string[], present: string[] }} load 工具桥给这个智能体加上这几个
 */
export function loaderOf(server, offered, load) {
  const name = loaderNameOf(server)
  return {
    environment: 'independent',  // 宿主进程里执行，不碰会话沙箱（官方 ToolDefinition.environment 的说法）
    name,
    description: `Add tools from MCP server ${server} to your tool list. The system prompt lists them under "On-demand tools from MCP server ${server}".`,
    parameters: {
      type: 'object',
      properties: { tools: { type: 'array', items: { type: 'string' }, description: 'Tool names exactly as that list shows them.' } },
      required: ['tools'],
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`${name} requires an agent`)
      const requested = Array.isArray(args?.tools) ? args.tools.map(String) : []
      if (requested.length === 0) throw new Error(`${name} requires at least one tool name`)
      const available = new Set(offered().map(tool => tool.name))
      const unknown = requested.filter(tool => !available.has(tool))
      if (unknown.length > 0) {
        throw new Error(`MCP server ${server} does not offer ${unknown.map(tool => `"${tool}"`).join(', ')}; use names from its on-demand tool list`)
      }
      const { added, present } = load(agent, [...new Set(requested)])
      return [
        ...added.length > 0 ? [`Loaded: ${added.join(', ')}.`] : [],
        ...present.length > 0 ? [`Already loaded: ${present.join(', ')}.`] : [],
      ].join('\n')
    },
  }
}

/**
 * 给一个智能体挂各个按需服务的目录段（官方位置 MCP_SERVERS、段名 mcp:<服务名>:tools）。官方 alpha.3 把目录放进加载器的
 * `guidance`，但按智能体提供的工具官方不替我们渲染 guidance（同官方网页搜索、计划模式，由提供方自己按登记表算），
 * 所以照旧注册段落：加载器对这个智能体可见（没被回答方式收掉）才出目录。
 * @param {object} agent
 * @param {Map<string, object[]>} groups 服务名 → 它的按需工具描述
 * @param {(server: string) => object[]} offeredOf 这一步能加载的（已按回答方式筛过）
 * @param {(name: string) => boolean} visible 名字对这个智能体是否可见
 */
export function attachCatalogs(agent, groups, offeredOf, visible) {
  const prompt = agent.ctx.systemPrompt
  if (prompt === undefined) return
  for (const server of groups.keys()) {
    prompt.section({
      name: `mcp:${server}:tools`,
      order: prompt.getSectionOrder('MCP_SERVERS'),
      interpolate: false,
      text: () => (visible(loaderNameOf(server)) ? catalogOf(server, offeredOf(server)) : ''),
    })
  }
}

/** 系统提示里的目录：按名字排，每行名字加描述的第一行（同官方 McpToolLoader.catalog） */
export function catalogOf(server, tools) {
  if (tools.length === 0) return ''
  const lines = [...tools].sort((a, b) => (a.name < b.name ? -1 : 1)).map((tool) => {
    const summary = summaryOf(tool.description ?? '')
    return summary === '' ? `- ${tool.name}` : `- ${tool.name}: ${summary}`
  })
  return [
    `### On-demand tools from MCP server ${server}`,
    `These tools are not in your tool list. Before calling one, load it with ${loaderNameOf(server)}.`,
    lines.join('\n'),
  ].join('\n\n')
}

/** 描述的第一行，空白压成一个空格，超长截断加省略号（同官方 McpToolLoader.summary） */
function summaryOf(description) {
  const [first = ''] = description.trim().split('\n', 1)
  const line = first.replaceAll(/\s+/g, ' ').trim()
  if (line.length <= DESCRIPTION_MAX_LENGTH) return line
  return `${truncateWithoutSplittingSurrogatePair(line, DESCRIPTION_MAX_LENGTH - 3)}...`
}
