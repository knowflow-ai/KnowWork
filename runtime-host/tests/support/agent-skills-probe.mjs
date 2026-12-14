/**
 * 测试用插件：子智能体的会话一建好（官方 session/created，在建智能体、跑 agent/created 之前），就按配置给它设能用的技能
 * （扮演扩展按节点收窄技能，见 state.mjs 的 setAgentSkills）。只在 tests/agent-skills.test.mjs 里经测试配置挂上。
 *
 * 要在建智能体之前设：技能提供方是在 agent/created 里登记的，登记时就会列一次目录；在 agent/created 里才设，和提供方
 * 谁先跑说不准（本机常过、CI 上会挂）。真的扩展同样先设再建（SOP 插件先定好子会话编号、设好名单，再让官方建子智能体）。
 * 子会话的父子关系从会话头（origin、parentSession）认，这时已经有了。
 *
 * 按相对路径引宿主插件的 state.mjs，不按包名：测试宿主的配置档把 plugins/dsh-host 链进去，宿主加载的就是这个文件；
 * runtime-host/node_modules 里没有 @knowwork/dsh-host（本机开发栈会建这个链接，CI 的 npm ci 不建），按包名引在 CI 上
 * 找不到，插件被跳过、名单没设上。
 */

import { resolveRootSession, setAgentSkills } from '../../plugins/dsh-host/src/state.mjs'

export const name = 'kw-test-agent-skills'

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx, config = {}) {
  ctx.on('session/created', (session) => {
    if (session?.header?.origin !== 'subagent') return
    const root = resolveRootSession(session)
    if (root !== undefined) setAgentSkills(root, String(session.id), config.allow ?? [])
  }, { global: true })
}
