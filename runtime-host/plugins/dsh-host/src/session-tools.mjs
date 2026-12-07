/**
 * 业务工具的提供方登记表：工具桥把每段会话的业务工具放在这里，宿主插件这一层 `ctx.tools.include` 一次，按智能体给。
 *
 * 照官方 DSH 0.2.3-alpha.3 的按智能体提供工具（@deepseek-ai/dsh-tools 的 AgentToolRegistry 与设计说明
 * 2026-11-19-composable-tool-registries）：工具对智能体是「继承来的」，所以回答方式、技能锁、会话策略都用官方 `restrict`
 * 统一收窄，和官方工具一个规矩；工具在不在由提供方在状态变了时 `offer`，每一步开始时官方按当时看到的拍快照。
 * 官方不推荐把按智能体的工具直接注册在 `agent.ctx` 里：那样算智能体自己那一层，`restrict` 管不到（我们 alpha.2 时
 * 就是这么做的，回答方式只好靠 `when` 条件、技能锁只好延后注册）。
 *
 * 和官方 AgentToolRegistry 不同的一点：官方一个名字只有一份定义，我们每段会话的同名业务工具定义不一样（知识检索的参数
 * 按会话裁过，MCP 工具因人而异），所以定义按根会话存，智能体看它所在会话的那份。契约照官方 `include` 要的两个方法：
 * - 带作用域（智能体）：只给提供方 offer 给这个智能体的；不往子智能体传（子智能体由工具桥各自 offer）；
 * - 不带作用域：每个名字给一份代表定义（官方用它算 `restrict` 认得的名字、做目录；不能同名多份，否则官方报组合冲突）。
 *   不带智能体的调用会走到代表定义，业务工具的 execute 自己核对 exec.agent（官方说明里按智能体的工具也这样）。
 */

export class SessionToolRegistry {
  /** 根会话 id → 这段会话的定义（名字 → 定义），含按需 MCP 的工具与加载器；拉到工具时登记，会话释放时删 */
  #sessions = new Map()
  /** 智能体 → 它此刻看得到的定义（名字 → 定义） */
  #offered = new WeakMap()

  /**
   * 登记一段会话的全部业务工具定义（offer 之前先登记，名字才能写进 `restrict` 的放行名单）。
   * @param {string} rootId
   * @param {readonly object[]} definitions
   */
  define(rootId, definitions) {
    this.#sessions.set(rootId, new Map(definitions.map(definition => [definition.name, definition])))
  }

  /** 这段会话登记过的定义（名字 → 定义）；没有返回 undefined */
  definitionsOf(rootId) {
    return this.#sessions.get(rootId)
  }

  /** 会话释放：删掉它的定义（已经给出去的智能体随官方释放，WeakMap 自己收） */
  forget(rootId) {
    this.#sessions.delete(rootId)
  }

  /**
   * 换掉一个智能体看得到的业务工具（同官方 AgentToolRegistry.set）：下一步开始时生效。
   * @param {object} agent
   * @param {readonly object[]} definitions 这段会话登记过的定义里的一部分
   */
  offer(agent, definitions) {
    this.#offered.set(agent, new Map(definitions.map(definition => [definition.name, definition])))
  }

  /** @param {string} name @param {object} [scope] */
  get(name, scope) {
    if (scope !== undefined) return this.#offered.get(scope)?.get(name)
    for (const definitions of this.#sessions.values()) {
      const definition = definitions.get(name)
      if (definition !== undefined) return definition
    }
    return undefined
  }

  /** @param {object} [scope] */
  getAll(scope) {
    if (scope !== undefined) return [...this.#offered.get(scope)?.values() ?? []]
    const seen = new Map()
    for (const definitions of this.#sessions.values()) {
      for (const [name, definition] of definitions) if (!seen.has(name)) seen.set(name, definition)
    }
    return [...seen.values()]
  }
}
