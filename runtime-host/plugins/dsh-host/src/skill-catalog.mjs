/**
 * 技能清单与内容的拉取（技能提供方）。
 *
 * 宿主插件回调业务服务统一走 `/internal/extensions/{plugin}/{operation}`，这里是 `skills` 的两个操作：
 * - `GET /catalog`：本会话可用技能清单（已发布版本），每项带 allowedTools / completionTools / unlocks；
 *   bundledOff 是本空间停用了的自带技能名字（bundled-skills 不给这个会话注册它们）；
 * - `GET /content?name=&digest=`：一个技能的 SKILL.md 正文；
 * - `GET /files?name=&digest=`：一个技能 SKILL.md 以外的附带文件（脚本、参考资料、模板），加载时落到执行环境（skill-files.mjs）。
 * 令牌是业务服务签发的受众 skills 短期令牌，宿主只转交不解读。
 *
 * 业务服务返回的内容按不可信输入校验；正文按清单里的 contentDigest 做 SHA-256 校验，不符就不交给模型。
 * 清单按根会话拉一次（ensureCatalog 记住进行中的请求），工具桥、技能提供方、技能门读同一份；清单变了（staleCatalog）下次重拉。
 */

import { createHash } from 'node:crypto'

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const DIGEST = /^[0-9a-f]{64}$/
const MAX_SKILLS = 64
const MAX_TOOLS = 64
const MAX_DESCRIPTION = 2000
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 10_000
// 附带文件：业务服务那边合计不超过 50MB（解开后），base64 以后再大三分之一
const MAX_FILES_RESPONSE_BYTES = 72 * 1024 * 1024
const FILES_TIMEOUT_MS = 60_000
// 同业务服务上传技能包的文件数上限（skills/package.py），两边一起改
const MAX_FILES = 10_000
const MAX_FILE_PATH = 512

/** 业务服务拒绝、不可达或返回了不合格的内容。message 可以给模型看，不含内部细节。 */
export class SkillCatalogError extends Error {}

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

function toolsOf(value, field, name) {
  if (!Array.isArray(value) || value.length > MAX_TOOLS || value.some(t => typeof t !== 'string' || !TOOL_NAME.test(t))) {
    throw new SkillCatalogError(`技能 ${name} 的 ${field} 格式错误`)
  }
  return Object.freeze([...new Set(value)])
}

/**
 * @typedef {object} CatalogSkill
 * @property {string} name
 * @property {string} description
 * @property {string} version
 * @property {string} digest 发布包摘要，拉内容时带上
 * @property {string} contentDigest SKILL.md 正文摘要
 * @property {readonly string[]} allowedTools
 * @property {readonly string[]} completionTools 任一成功即算完成
 * @property {readonly string[]} unlocks 本技能认领的专业工具：加载本技能前对模型不可见
 * @property {boolean} modelInvocable
 * @property {boolean} userInvocable
 * @property {string} scope
 * @property {boolean} resources 除了 SKILL.md 还有附带文件，加载时落到执行环境
 * @property {boolean} scripts 带脚本，加载时在正文末尾追加「脚本的环境」
 * @property {boolean} envFallback 填了值的凭据里有只能进环境变量的
 * @property {boolean} envProxied 填了值的凭据里有出网代理代填的
 */

/** @returns {CatalogSkill} */
function skillOf(raw) {
  if (typeof raw !== 'object' || raw === null) throw new SkillCatalogError('技能清单格式错误')
  const { name, description, version, digest, contentDigest, scope } = raw
  if (typeof name !== 'string' || name.length > 64 || !SKILL_NAME.test(name)) throw new SkillCatalogError('技能名称格式错误')
  if (typeof description !== 'string' || description.length === 0 || description.length > MAX_DESCRIPTION) {
    throw new SkillCatalogError(`技能 ${name} 的说明缺失或过长`)
  }
  if (typeof version !== 'string' || version.length === 0 || version.length > 64) throw new SkillCatalogError(`技能 ${name} 的版本格式错误`)
  if (!DIGEST.test(digest ?? '') || !DIGEST.test(contentDigest ?? '')) throw new SkillCatalogError(`技能 ${name} 的摘要格式错误`)
  const allowedTools = toolsOf(raw.allowedTools, 'allowedTools', name)
  const completionTools = toolsOf(raw.completionTools, 'completionTools', name)
  const unlocks = toolsOf(raw.unlocks, 'unlocks', name)
  if (unlocks.length > 0 && completionTools.length === 0) throw new SkillCatalogError(`技能 ${name} 解锁了专业工具却没有完成判据`)
  return Object.freeze({
    name, description, version, digest, contentDigest, allowedTools, completionTools, unlocks,
    modelInvocable: raw.modelInvocable !== false,
    userInvocable: raw.userInvocable !== false,
    scope: typeof scope === 'string' ? scope.slice(0, 32) : 'workspace',
    // 旧的业务服务不给这两项：当作只有说明
    resources: raw.resources === true,
    scripts: raw.scripts === true,
    // 凭据的交法：有只能进环境变量的（真值）或出网代理代填的（占位符），加载后让会话沙箱的守护进程重连，
    // 业务服务按报上来的加载过的技能把它们放进守护进程的环境变量（session-environment.mjs）
    envFallback: raw.envFallback === true,
    envProxied: raw.envProxied === true,
  })
}

/** 附带文件的相对路径：不许绝对路径、反斜杠、空段、`.`、`..`（业务服务上传时查过，这里再挡一道） */
function safeRelative(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_FILE_PATH || path.includes('\\') || path.includes('\0')) return false
  if (path.startsWith('/')) return false
  return path.split('/').every(part => part.length > 0 && part !== '.' && part !== '..')
}

/**
 * 校验业务服务给的附带文件：路径安全、不重复、内容按随附的 SHA-256 核对。SKILL.md 不在里面（正文另取、另校验）。
 * @returns {readonly { path: string, content: Buffer }[]}
 */
export function filesOf(body, name) {
  const list = body?.files
  if (!Array.isArray(list) || list.length > MAX_FILES) throw new SkillCatalogError(`技能 ${name} 的附带文件格式错误或数量超限`)
  const seen = new Set()
  return Object.freeze(list.map((item) => {
    const { path, sha256: digest, content } = item ?? {}
    if (!safeRelative(path) || path === 'SKILL.md' || seen.has(path)) throw new SkillCatalogError(`技能 ${name} 的附带文件路径不对`)
    if (!DIGEST.test(digest ?? '') || typeof content !== 'string') throw new SkillCatalogError(`技能 ${name} 的附带文件格式错误`)
    seen.add(path)
    const bytes = Buffer.from(content, 'base64')
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new SkillCatalogError(`技能 ${name} 的附带文件 ${path} 校验失败`)
    return Object.freeze({ path, content: bytes })
  }))
}

/** 校验整张清单：数量上限、名称唯一、一个专业工具只属于一个技能。 */
export function catalogOf(body) {
  const list = body?.skills
  if (!Array.isArray(list) || list.length > MAX_SKILLS) throw new SkillCatalogError('技能清单格式错误或数量超限')
  const skills = list.map(skillOf)
  if (new Set(skills.map(s => s.name)).size !== skills.length) throw new SkillCatalogError('技能清单里有重名技能')
  const owners = new Map()
  for (const skill of skills) {
    for (const tool of skill.unlocks) {
      if (owners.has(tool)) throw new SkillCatalogError(`工具 ${tool} 同时被技能 ${owners.get(tool)} 与 ${skill.name} 认领`)
      owners.set(tool, skill.name)
    }
  }
  return Object.freeze(skills)
}

/** 本空间停用了的自带技能：只认技能名，最多 MAX_SKILLS 个；缺了当作没停用。 */
export function bundledOffOf(body) {
  const list = body?.bundledOff ?? []
  if (!Array.isArray(list) || list.length > MAX_SKILLS || list.some(n => typeof n !== 'string' || !SKILL_NAME.test(n))) {
    throw new SkillCatalogError('停用的自带技能格式错误')
  }
  return Object.freeze([...new Set(list)])
}

async function readBody(response, maxBytes = MAX_RESPONSE_BYTES) {
  const text = await response.text()
  if (Buffer.byteLength(text) > maxBytes) throw new SkillCatalogError('业务服务响应过大')
  try {
    return text.length === 0 ? {} : JSON.parse(text)
  } catch {
    throw new SkillCatalogError('业务服务响应不是合法 JSON')
  }
}

export function createSkillClient({ baseUrl }) {
  const root = baseUrl.replace(/\/+$/, '')

  async function get(path, token, signal, payload, { maxBytes = MAX_RESPONSE_BYTES, timeoutMs = TIMEOUT_MS } = {}) {
    let response
    try {
      response = await fetch(`${root}${path}`, {
        ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) }),
        headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
        signal: signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new SkillCatalogError('业务服务不可达')
    }
    const body = await readBody(response, maxBytes)
    if (!response.ok) {
      const message = body?.error?.message
      throw new SkillCatalogError(typeof message === 'string' && message.length <= 500 ? message : `业务服务拒绝了请求（${response.status}）`)
    }
    return body
  }

  return {
    /** @returns {Promise<{ skills: readonly CatalogSkill[], bundledOff: readonly string[] }>} */
    async catalog(token) {
      const body = await get('/catalog', token)
      return { skills: catalogOf(body), bundledOff: bundledOffOf(body) }
    },

    /** 拉一个技能的正文并按清单里的摘要校验。 */
    async content(token, skill, signal) {
      const query = new URLSearchParams({ name: skill.name, digest: skill.digest })
      const body = await get(`/content?${query}`, token, signal)
      if (body?.name !== skill.name || body?.digest !== skill.digest || typeof body?.content !== 'string') {
        throw new SkillCatalogError(`技能 ${skill.name} 的内容与清单不符`)
      }
      if (sha256(body.content) !== skill.contentDigest) throw new SkillCatalogError(`技能 ${skill.name} 的内容校验失败`)
      return body.content
    },

    /** 拉一个技能的附带文件（钉在清单里的版本上），逐个校验（filesOf）。 */
    async files(token, skill, signal) {
      const query = new URLSearchParams({ name: skill.name, digest: skill.digest })
      const body = await get(`/files?${query}`, token, signal, undefined,
        { maxBytes: MAX_FILES_RESPONSE_BYTES, timeoutMs: FILES_TIMEOUT_MS })
      return filesOf(body, skill.name)
    },

    /** 这些技能跑命令时要带的环境变量（只有给本机宿主的公开入口有这个接口，只给个人技能的值）。 */
    async env(token, skills, signal) {
      const body = await get('/env', token, signal, { skills })
      const env = body?.env
      if (env === null || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some(value => typeof value !== 'string')) {
        throw new SkillCatalogError('技能的环境变量格式不对')
      }
      return Object.freeze({ ...env })
    },
  }
}

let defaultClient
/** 宿主进程内共用的客户端；地址取环境变量 KNOWWORK_SKILLS_BASE_URL。 */
export function skillClient() {
  defaultClient ??= createSkillClient({
    baseUrl: process.env.KNOWWORK_SKILLS_BASE_URL ?? 'http://127.0.0.1:8001/internal/extensions/skills',
  })
  return defaultClient
}

/**
 * 根会话的技能清单，只拉一次。会话打开时没带技能令牌的返回空清单。同时记下本空间停用的自带技能
 * （root.bundledOff，没带令牌时为空）。
 * 拉取失败时抛出，调用方（agent/created）据此让会话打开失败（失败关闭）。
 * @returns {Promise<readonly CatalogSkill[]>}
 */
export function ensureCatalog(root) {
  if (root.skillAccess === undefined) return Promise.resolve(Object.freeze([]))
  root.skillCatalogPromise ??= skillClient().catalog(root.skillAccess.token).then(
    ({ skills, bundledOff }) => { root.skillCatalog = skills; root.bundledOff = bundledOff; return skills },
    error => {
      const reason = error instanceof SkillCatalogError ? error.message : '拉取失败'
      throw new Error(`knowwork-skills: 会话 ${root.id} 拉取技能清单失败：${reason}`)
    },
  )
  return root.skillCatalogPromise
}

/**
 * 技能清单变了（本机宿主对齐合同时看到 skillsVersion 变了，见桌面端 session-entry.mjs）：下次要清单时重新拉，并通知这段会话
 * 登记过的技能提供方（官方技能注册表缓存着各提供方交出的清单，要提供方调登记时拿到的 invalidate 才重列，见 watchCatalog）。
 * 上一份留着（root.skillCatalog），重拉完成之前认 /技能名、技能门照旧用它，拉到了再换。
 */
export function staleCatalog(root) {
  root.skillCatalogPromise = undefined
  for (const notify of root.catalogWatchers ?? []) notify()
}

/** 清单变了时要通知的（技能提供方登记时交来官方的 invalidate）；返回取消的函数 */
export function watchCatalog(root, notify) {
  root.catalogWatchers ??= new Set()
  root.catalogWatchers.add(notify)
  return () => root.catalogWatchers.delete(notify)
}

/**
 * 技能提供方每次列技能时要的清单：会话打开之后清单变过的（staleCatalog）重新拉；重拉失败不让会话出错，先用上一份，下次再拉。
 * @returns {Promise<readonly CatalogSkill[]>}
 */
export async function currentCatalog(root) {
  try {
    return await ensureCatalog(root)
  } catch {
    root.skillCatalogPromise = undefined
    return root.skillCatalog ?? Object.freeze([])
  }
}

/** 本会话清单里被认领的专业工具 → 认领它的技能名。 */
export function lockedTools(catalog) {
  return new Map(catalog.flatMap(skill => skill.unlocks.map(tool => [tool, skill.name])))
}
