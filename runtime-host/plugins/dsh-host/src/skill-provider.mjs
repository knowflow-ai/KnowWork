/**
 * 技能提供方：把业务服务给的「本会话可用技能清单（已发布版本）」交给 DSH 官方技能机制。
 *
 * 只用官方能力：
 * - 技能注册表 `@deepseek-ai/dsh-skill` 是「全局 + 按作用域分层」的，层按作用域键（官方用 agent 对象本身）
 *   归档；官方 `skill` 工具（`@deepseek-ai/dsh-tool-skill`）以 `scope: agent` 查目录与加载。
 *   `agent.ctx` 继承的是 agent-loop 的依赖，没有注入 skills，所以用官方 `createScope(ctx, agent)`
 *   从本插件的上下文铸一个同键的作用域，经它 `registerProvider()`，提供方就只落在该 agent 的层：
 *   每个会话只看到自己的技能，与工具桥按 agent 注册业务工具是同一个形态。agent 释放时撤销。
 *   目录消息、`skill` 工具、用户 `/技能名` 显式调用都由官方插件负责；
 * - 内容按需拉取：模型加载某个技能时才回调业务服务 `GET /content`，按会话打开时的版本摘要钉住，
 *   拉到的正文按清单里的 contentDigest 校验；
 * - 附带文件（脚本、参考资料、模板）：官方技能工具只报资源目录、不替模型取文件，文件要提供方自己落好。加载时按摘要
 *   拉下来落到执行环境（skill-files.mjs，按配置 files 分桌面端缓存与云端会话工作区），资源目录报那里；落不成时技能照常
 *   加载，资源目录说明这次没取到；
 * - 脚本的环境：照官方 dsh-skill-office 的 pythonEnvironment（0.2.3-alpha.2），技能作者不写解释器，带脚本的技能加载时由
 *   提供方按执行环境（配置 scriptEnvironment）在正文末尾追加一段；
 * - 本会话（清单与自带技能，见 bundled-skills）与全局都没有技能时，用官方 `restrict` 收掉 `skill` 工具，不给模型一个空工具。
 *
 * 技能的环境变量：云端由业务服务在沙箱执行接口里加，宿主不经手。用户电脑上的本机宿主（配置 deliverEnv，桌面配置层打开）
 * 命令在本机跑，要自己带上：加载技能拉正文时一并向业务服务要这个会话加载过的技能的环境变量（只给个人技能的），存进
 * root.skillEnv，本机宿主的子进程据此加进命令（由挂这个插件的扩展提供）。在拉正文时要而不是加载之后，
 * 是因为官方等正文拉完才把技能交给模型，之后模型跑的命令一定拿得到。
 *
 * 专业工具的解锁：模型经 `skill` 工具成功加载技能（官方 `tools/result`），或用户 `/技能名` 显式调用
 * 之后，解锁该技能认领的专业工具（skill-unlock）。
 * 显式调用由官方 tool-skill 在 `agent/pre-step` 里注入正文，但这一步的工具清单在 pre-step 之前就已组装，
 * 等看到注入再解锁就晚了一步。所以按官方同一条规则（tool-skill 的 SKILL_GESTURE：前后是空白的
 * `/kebab-name`，只认用户可调用的技能）识别用户消息里的 `/技能名`，分两处处理：
 * - 消息进收件箱时（会话事件 `agent/inbox/spliced`，早于该回合的组装）就解锁专业工具，
 *   模型第一次请求就能用上；
 * - 消息在回合里写进会话日志时（`user/message`）才记进本轮的技能门，因为 `turn/start` 会清空上一轮的记录。
 */

import { createScope } from '@deepseek-ai/dsh-scope'
import { bundledFor } from './bundled-skills.mjs'
import { skillClient, currentCatalog, ensureCatalog, lockedTools, watchCatalog } from './skill-catalog.mjs'
import { filesConfigOf, placeSkillFiles } from './skill-files.mjs'
import { gateSkillsByMode } from './answer-mode.mjs'
import { gateSkillsByAgent } from './agent-skills.mjs'
import { lockTools, unlockSkill } from './skill-unlock.mjs'
import { recordFact, resolveRootSession, skillLoaded } from './state.mjs'

export const name = 'knowwork-skill-provider'
export const inject = ['agents', 'tools', 'skills']

const PROVIDER = 'knowwork'
const SKILL_TOOL = 'skill'

/**
 * 带脚本的技能正文末尾追加的一段，按执行环境选（意思照官方 dsh-skill-office 的两段 Python environment，加上云端沙箱那种）：
 * - workspace-dependencies：桌面端有随包运行时（挂着 load_workspace_dependencies）；
 * - user：桌面端没有随包运行时（开发机），用这台电脑上已有的，缺库告诉用户、不擅自装；
 * - sandbox：服务端，脚本在会话沙箱里跑，库在沙箱镜像里（同一份清单：deploy/docker/sandbox.Dockerfile）。
 */
export const SCRIPT_ENVIRONMENTS = Object.freeze({
  'workspace-dependencies': '用户或项目（AGENTS.md）明确要求用哪个环境的，先照办。否则先调一次 `load_workspace_dependencies`：'
    + 'Python 脚本用它返回的 `python` 跑，Node 脚本用它返回的 `node` 跑、`NODE_PATH` 设成它返回的 `nodePackages`。'
    + '脚本要的库都在这份随包运行时里，不要装包，也不要去找这台电脑上别的 Python。这个工具不在时，用已经配好的环境，'
    + '缺的依赖真挡住了这件事才告诉用户。',
  user: '用户或项目（AGENTS.md）明确要求用哪个环境的，先照办。否则用 PATH 上已有的 `python3`、`node`。跑第一个脚本前先检查'
    + '脚本要的库能不能 import；缺了就告诉用户要装哪些包，用户同意之前不往全局环境里装，也不要去找这台电脑上别的、碰巧装了'
    + '这些库的 Python 凑合。',
  sandbox: '脚本在这段对话的沙箱里跑，直接用 `python3`、`node`。常用的库（Python 的 pandas、numpy、openpyxl、XlsxWriter、'
    + 'matplotlib、python-docx、python-pptx、Pillow、markitdown 等，Node 的 docx、pptxgenjs）沙箱里都带着，不要装包；'
    + '真缺了就告诉用户缺哪个。',
})

function withScriptEnvironment(content, environment) {
  return `${content.trimEnd()}\n\n## 脚本的环境\n\n${SCRIPT_ENVIRONMENTS[environment]}`
}

/** 资源目录：有附带文件的报落好的目录，没有的、落不成的报一句描述（官方 opaque） */
async function resourceBaseOf(root, skill, settings, options) {
  const plain = { kind: 'opaque', description: `KnowWork 技能 ${skill.name} ${skill.version}：只有说明，没有附带文件` }
  if (!skill.resources) return plain
  try {
    const dir = await placeSkillFiles(root, settings.files, skill, {
      fetchFiles: () => skillClient().files(root.skillAccess.token, skill, options?.signal),
      fs: settings.fs(),
      cwd: options?.cwd,
      signal: options?.signal,
    })
    return dir === undefined ? plain : { kind: 'directory', path: dir }
  } catch (error) {
    if (options?.signal?.aborted) throw error
    settings.logger?.warn('skill %s files not placed: %s', skill.name, error instanceof Error ? error.message : String(error))
    return {
      kind: 'opaque',
      description: `KnowWork 技能 ${skill.name} ${skill.version}：附带文件（脚本、参考资料）这次没取到，用不了；`
        + '只按说明能做的照做，要用到附带文件的告诉用户稍后再试',
    }
  }
}

function candidateOf(skill) {
  return {
    name: skill.name,
    description: skill.description,
    invocation: { modelInvocable: skill.modelInvocable, userInvocable: skill.userInvocable },
    source: `knowwork:${skill.scope}`,
    provider: PROVIDER,
    rank: 100,
    locator: Object.freeze({ name: skill.name, digest: skill.digest }),
    metadata: Object.freeze({ version: skill.version, digest: skill.digest }),
  }
}

/**
 * 一个会话（agent）的技能提供方。令牌每次现取，续期后下一次加载即生效。settings 见 apply（deliverEnv、files、scriptEnvironment）。
 * 清单每次现取（currentCatalog）：官方每一步前都重列技能目录（dsh-tool-skill 的 agent/pre-step），会话打开以后清单变了
 * （本机对话装了新技能，staleCatalog）这里就交新的，官方据此提示「技能目录变了」，用户 /技能名 也认得。新技能认领的专业工具
 * 要等会话下次打开才收窄（同策略变了，官方施加过的收窄换不掉）。
 */
function providerFor(root, settings) {
  return {
    name: PROVIDER,
    list: async () => (await currentCatalog(root)).map(candidateOf),
    get: async (candidate, options) => {
      const skill = (await currentCatalog(root)).find(item => item.name === candidate?.locator?.name)
      if (skill === undefined || candidate.locator.digest !== skill.digest || root.skillAccess === undefined) return undefined
      const content = await skillClient().content(root.skillAccess.token, skill, options?.signal)
      const resourceBase = await resourceBaseOf(root, skill, settings, options)
      if (settings.deliverEnv) {
        const skills = [...new Set([...root.loadedSkills, skill.name])]
        root.skillEnv = await skillClient().env(root.skillAccess.token, skills, options?.signal)
      }
      return {
        name: skill.name,
        description: skill.description,
        invocation: { modelInvocable: skill.modelInvocable, userInvocable: skill.userInvocable },
        source: `knowwork:${skill.scope}`,
        provider: PROVIDER,
        resourceBase,
        metadata: candidate.metadata,
        content: skill.scripts ? withScriptEnvironment(content, settings.scriptEnvironment) : content,
      }
    },
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ deliverEnv?: boolean, files?: object, scriptEnvironment?: string }} [config]
 *   deliverEnv：本机宿主取技能的环境变量（见文件开头），服务端宿主不开；
 *   files：附带文件落在哪（skill-files.mjs 的 filesConfigOf），默认 session；
 *   scriptEnvironment：带脚本的技能追加哪段环境说明（SCRIPT_ENVIRONMENTS 的键），默认 user
 */
export function apply(ctx, config = {}) {
  const scriptEnvironment = config.scriptEnvironment ?? 'user'
  if (!Object.hasOwn(SCRIPT_ENVIRONMENTS, scriptEnvironment)) {
    throw new Error(`knowwork-skill-provider: scriptEnvironment 只能是 ${Object.keys(SCRIPT_ENVIRONMENTS).join('、')}`)
  }
  const settings = Object.freeze({
    deliverEnv: config.deliverEnv === true,
    files: filesConfigOf(config.files),
    scriptEnvironment,
    // 文件服务可选（同官方 dsh-skill-filesystem 用 ctx.get('fs')）：只有 session 落法要它
    fs: () => ctx.get('fs'),
    logger: ctx.logger,
  })
  /** 宿主会话 id → 根 agent，用来把会话事件里的显式调用对应回 agent。 */
  const rootAgents = new Map()
  /** agent → 为它铸的作用域（释放时撤销提供方）。 */
  const scopes = new WeakMap()

  function loaded(agent, root, skillName, mode) {
    const skill = root.skillCatalog?.find(s => s.name === skillName)
    if (skill === undefined) return
    unlockSkill(agent, skillName)
    root.loadedSkills.add(skillName)  // 之后这个会话跑的命令带上它的环境变量（云端由业务服务注入、宿主不经手值；本机见 deliverEnv）
    skillLoaded(root, skill)
    const unlocked = [...skill.unlocks]
    const sessionId = String(agent.session.id)
    // 只有声明了完成判据的技能才进技能门；子 Agent 加载的不约束根会话的最终回答
    if (sessionId === root.id && skill.completionTools.length > 0) root.gate.loaded.set(skillName, skill.completionTools)
    const record = () => recordFact(root, 'skill/loaded', { sessionId, skill: skillName, version: skill.version, mode, unlocked })
    // 用户 /技能名 是在会话日志的 session/event 监听里认出来的：官方在派发日志事件时拒绝往同一份日志里重入写（失败只记日志），
    // 这条事实挪到下一个微任务再写；解锁、技能门照旧当场生效
    if (mode === 'manual') queueMicrotask(record)
    else record()
  }

  ctx.on('agent/created', async ({ agent }) => {
    const root = resolveRootSession(agent.session)
    if (root === undefined) return
    const catalog = await ensureCatalog(root)
    if (catalog.length === 0) {
      // 这个会话也没有自带技能（按会话注册，本空间可能全停用了），全局也没有，才收掉 skill 工具
      const global = await ctx.skills.list().catch(() => [])
      const none = global.length === 0 && bundledFor(root, catalog).length === 0
      if (none && ctx.tools.get(SKILL_TOOL) !== undefined) agent.ctx.tools.restrict({ deny: [SKILL_TOOL] })
      // 清单现在是空的也照样登记提供方：会话打开以后才装的技能（本机对话，见 providerFor）要从这里进来。没令牌就不会有
      if (none || root.skillAccess === undefined) return
    }
    lockTools(agent, lockedTools(catalog))
    const scope = createScope(ctx, agent)
    scopes.set(agent, scope)
    // 官方交来的 control：清单变了（staleCatalog）调它的 invalidate，官方才丢掉缓存的清单、下一步重列；登记撤掉时不再通知
    scope.ctx.skills.registerProvider((control) => {
      if (typeof control?.invalidate === 'function') {
        const unwatch = watchCatalog(root, () => control.invalidate())
        control.signal?.addEventListener('abort', unwatch, { once: true })
      }
      // 不能用技能的回答方式下一个不给（官方 alpha.3 起目录不跟着 skill 工具被收窄而藏掉，见 answer-mode）
      return gateSkillsByAgent(root, agent, gateSkillsByMode(root, providerFor(root, settings), control))
    })
    if (root.id === String(agent.session.id)) rootAgents.set(root.id, agent)
  })

  ctx.on('agent/disposed', async ({ agent }) => {
    const id = String(agent.session.id)
    if (rootAgents.get(id) === agent) rootAgents.delete(id)
    const scope = scopes.get(agent)
    scopes.delete(agent)
    await scope?.dispose()
  })

  ctx.on('tools/result', (exec, result) => {
    if (exec.name !== SKILL_TOOL || exec.agent === undefined || result.isError !== false) return undefined
    if (ctx.tools.get(SKILL_TOOL, exec.agent) === undefined) return undefined
    const root = resolveRootSession(exec.agent.session)
    const skillName = exec.arguments?.name
    if (root !== undefined && typeof skillName === 'string') loaded(exec.agent, root, skillName, 'automatic')
    return undefined
  })

  ctx.on('session/event', (session, event) => {
    const agent = rootAgents.get(String(session.id))
    const root = agent === undefined ? undefined : resolveRootSession(session)
    if (root?.skillCatalog === undefined) return
    const invoked = message => invokedSkillNames(message).filter(
      name => root.skillCatalog.some(s => s.name === name && s.userInvocable))
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data?.inserted ?? []) {
        if (message?.source?.kind === 'user') for (const name of invoked(message)) unlockSkill(agent, name)
      }
    } else if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      for (const name of invoked(event.data)) loaded(agent, root, name, 'manual')
    }
  })
}

/** 与官方 tool-skill 的 SKILL_GESTURE 相同：前后是空白（或行首行尾）的 `/kebab-name`。 */
const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g

function invokedSkillNames(message) {
  const names = new Set()
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    for (const match of block.text.matchAll(SKILL_GESTURE)) names.add(match[2])
  }
  return [...names]
}
