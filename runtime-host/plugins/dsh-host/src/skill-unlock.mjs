/**
 * 专业工具的解锁：被某个技能认领的专业工具，在模型加载该技能之前不可见。
 *
 * DSH 官方没有「加载技能后才露出工具」的机制（tool-skill 只出目录与加载工具，不看 allowed-tools），
 * 所以用官方的收窄自己组合，按 agent 记账（照 DSH 0.2.3-alpha.3 的规则）：
 * - 业务工具（工具桥放在提供方登记表里，见 session-tools.mjs）和官方插件的工具对智能体都是继承来的，一律
 *   `agent.ctx.tools.restrict({ deny: [名字] })`，解锁时调它返回的撤销函数。`deny` 接受还没有人提供的名字，不用先看工具在不在
 *   （alpha.2 时业务工具注册在智能体自己那一层、restrict 管不到，只好先不注册、解锁时再注册）；
 * - 再加一道 agent 级 `guard`：没解锁就调用一律拒绝，并告诉模型先加载哪个技能。guard 不能被别的插件推翻。
 * 解锁按 agent 生效：子 Agent 自己加载技能才解锁自己的工具（官方作用域链不把父 agent 的收窄带给子 agent，见 session-policy）。
 *
 * lockTools 幂等：工具桥与技能提供方在各自的 agent/created 里都会调用，谁先谁后都一样。
 */

/** @type {WeakMap<object, { owners: Map<string, string>, unlocked: Set<string>, lifts: Map<string, () => void> }>} */
const books = new WeakMap()

/**
 * 给 agent 锁上技能认领的工具，并装上 guard。幂等，第二次起直接返回。
 * @param {object} agent
 * @param {Map<string, string>} owners 专业工具 → 认领它的技能名
 */
export function lockTools(agent, owners) {
  if (owners.size === 0 || books.has(agent)) return
  const book = { owners: new Map(owners), unlocked: new Set(), lifts: new Map() }
  books.set(agent, book)
  for (const name of owners.keys()) book.lifts.set(name, agent.ctx.tools.restrict({ deny: [name] }))
  agent.ctx.tools.guard(exec => {
    if (!book.owners.has(exec.name) || book.unlocked.has(exec.name)) return undefined
    return `工具 ${exec.name} 需要先加载技能 ${book.owners.get(exec.name)} 才能使用`
  })
}

/**
 * 解锁一个技能认领的全部工具。返回本次新解锁的工具名（重复加载同一技能返回空数组）。
 * @param {object} agent
 * @param {string} skillName
 */
export function unlockSkill(agent, skillName) {
  const book = books.get(agent)
  if (book === undefined) return []
  const opened = []
  for (const [name, owner] of book.owners) {
    if (owner !== skillName || book.unlocked.has(name)) continue
    book.unlocked.add(name)
    book.lifts.get(name)?.()
    book.lifts.delete(name)
    opened.push(name)
  }
  return opened
}
