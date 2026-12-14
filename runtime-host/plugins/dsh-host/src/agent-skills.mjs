/**
 * 按子会话收窄技能：扩展给某个子智能体设了能用的技能（state.mjs 的 setAgentSkills）时，技能提供方给它列目录、加载正文都只认那几个。
 *
 * 官方技能注册表没有按智能体收窄的接口（@deepseek-ai/dsh-skill 0.2.3-alpha.4 的 SkillRegistry 只有登记和按作用域链读），
 * 但智能体的作用域父级是它的预设、不是父智能体（dsh-agent-preset-registry 的 bindScopeParent），根会话那层的技能不会漏给
 * 子智能体；我们的提供方本来就在每个智能体自己那层登记一份，所以在这一份上过滤就够（同 answer-mode 的 gateSkillsByMode）。
 * 名单每次现取：扩展可能在子智能体建好以后才补设（例如宿主重启后取回）。
 */

import { agentSkillsOf } from './state.mjs'

/**
 * @param {object} root 根会话的状态
 * @param {{ session: { id: unknown } }} agent 这个提供方登记在谁身上
 * @param {{ list: Function, get: Function }} provider
 */
export function gateSkillsByAgent(root, agent, provider) {
  const allowed = () => agentSkillsOf(root, String(agent.session.id))
  return {
    ...provider,
    async list(options) {
      const names = allowed()
      const listed = await provider.list(options)
      return names === undefined ? listed : listed.filter(candidate => names.has(candidate?.name))
    },
    async get(candidate, options) {
      const names = allowed()
      if (names !== undefined && !names.has(candidate?.name)) return undefined
      return provider.get(candidate, options)
    },
  }
}
