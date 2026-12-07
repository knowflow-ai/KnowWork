/**
 * 会话策略 deny 名单的施加规则，根会话（session-policy）与子 Agent（subagent-policy）共用。
 *
 * 照官方 DSH 0.2.3-alpha.3：`tools.restrict` 收窄继承来的工具，`deny` 接受还没有人提供的名字。业务工具放在工具桥的
 * 提供方登记表里（session-tools.mjs），对智能体也是继承来的，所以官方工具、业务工具一次 `restrict({ deny })` 就够
 * （alpha.2 时 restrict 遇到不认识的名字会抛错、管不到智能体自己那一层注册的业务工具，只好分三类：全局工具收窄、
 * 业务工具不注册、未知名字忽略）。未知名字不致命，由工具桥记一条宿主日志（`unknownDenied`）。
 * 再加一道 agent 级 `guard`：凭空调用也拒绝执行，且其他插件无法推翻。
 */

export const DENY_REASON = name => `工具 ${name} 不在本会话的授权范围内`

/** 策略里的 deny 名单（不合法时视为空）。 */
export function denyOf(state) {
  const deny = state?.policy?.deny
  return Array.isArray(deny) ? deny : []
}

/** 名字是否在会话策略的 deny 名单里。 */
export function isDenied(state, name) {
  return denyOf(state).includes(name)
}

/**
 * 给 agent 施加 deny：收窄 + guard。
 * @param {object} agent
 * @param {readonly string[]} deny
 */
export function applyDeny(agent, deny) {
  if (deny.length === 0) return
  agent.ctx.tools.restrict({ deny: [...new Set(deny)] })
  const denied = new Set(deny)
  agent.ctx.tools.guard(exec => denied.has(exec.name) ? DENY_REASON(exec.name) : undefined)
}

/**
 * deny 名单里既不是宿主提供的工具、也不是本会话业务工具的名字（只用来记日志）。
 * @param {readonly string[]} deny
 * @param {(name: string) => boolean} isGlobal 宿主有没有这个工具（官方插件提供的）
 * @param {ReadonlySet<string>} businessNames
 */
export function unknownDenied(deny, isGlobal, businessNames) {
  return deny.filter(name => !isGlobal(name) && !businessNames.has(name))
}
