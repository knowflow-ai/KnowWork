/**
 * 会话沙箱走 DSH 官方执行环境（v0.1.6 起）。
 *
 * 官方 dsh-environment 管执行协议与守护进程连接，dsh-tool-environment（切换风格）按会话的选择把声明了 `bound` 的官方
 * 工具（bash、read、write、edit…）送进选中的环境；我们只做两件事：每段对话登记一个执行环境（句柄 `session-<根会话>`，
 * 传输是业务服务到会话容器里官方守护进程的字节管道），和决定什么时候选它：
 *
 * - 用到才起容器：官方选主机时要到容器里核对目录，选择又是工具调用创建时同步读的，不能为当前这次临时去选。这段对话
 *   第一次调用要用容器的工具时，这一次照旧走老路（remote-fs、remote-subprocess，本来就按需起容器），同时在后台选中，
 *   之后的调用走执行环境；两条路是同一个容器、同一份文件。只问答的对话不起容器；
 * - 子智能体跟根会话用同一个容器（tests/session-environment.test.mjs 验证），根会话选中时把已有的子智能体一起选上，之后建的也选上；
 * - 切回老路：这段对话加载了要注入真值的技能（命令要注入真值、输出要打码，只有业务服务的执行接口做得到；业务服务在技能清单里
 *   用 envFallback 标出：没开出网代理时是填了值的技能，开了时是带「只能进环境变量」凭据的技能），
 *   或者有没声明执行环境的工具（第三方插件；选了容器它们会报 runs only in the local environment），这段对话不选、已选的切回；
 * - 部署不支持（沙箱镜像旧或守护进程版本和宿主对不上、关了 KNOWWORK_SANDBOX_ENVIRONMENT_ENABLED）：业务服务以 4409 关掉管道，
 *   之后整个宿主都只走老路。宿主把自己那份守护进程的摘要带过去，业务服务在容器里比对；
 * - 管道一时建不起来（业务服务的连接数满了、容器起不来、令牌或权限不对）：已选中的对话先退回老路，过一会儿再选，
 *   不让工具调用一直报错；
 * - 子智能体结束后它的会话会被摘出会话存储（往里写选择会抛错），销毁时从这组里去掉；切换时每个会话单独接住错误，
 *   这里的错一律不往外抛：宿主进程对没接住的异常直接退出（dsh-app-boot），整个共享宿主的对话都会断；
 * - 闲置断开：一段时间没有调用就关掉连接，容器照常空闲回收，官方登记表下次调用自己重连；
 * - 占位符刷新：加载了带代填凭据的技能，下一次没有调用在跑的时候断开连接，重连时守护进程拿到最新的占位符；
 * - 选择会写进会话日志、宿主重启后照样恢复，所以每个根会话建好（含恢复）就登记执行环境（登记不连容器）。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { getSession, onSessionDropped, onSkillLoaded, resolveRootSession } from './state.mjs'

export const name = 'knowwork-session-environment'
export const inject = ['environments', 'toolEnvironments', 'tools']

const UNAVAILABLE = 4409
// 业务服务建不起管道时的关闭码（连接数满、容器起不来是 1011，令牌、权限是 4401、4403）：已选中的对话先退回老路
const TRANSIENT = new Set([1011, 4401, 4403])
const DEFAULT_IDLE_MS = 10 * 60_000
const RETRY_MS = 60_000
const ROOT_WAIT_TRIES = 100
const ROOT_WAIT_MS = 20

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 等根会话的状态与工具令牌就绪（它和本插件都在 agent/created 里建，先后不定） */
async function rootOf(session) {
  for (let attempt = 0; attempt < ROOT_WAIT_TRIES; attempt += 1) {
    const root = resolveRootSession(session)
    if (root?.toolAccess?.token !== undefined) return root
    await sleep(ROOT_WAIT_MS)
  }
  return undefined
}

/** 宿主这份官方守护进程的摘要：业务服务拿它比对容器里那份，对不上（沙箱镜像和宿主不是同一版 DSH）就当部署不支持 */
function daemonDigest() {
  try {
    const lib = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-environment')))
    return createHash('sha256').update(readFileSync(join(lib, 'daemon.js'))).digest('hex')
  } catch {
    return undefined  // 找不到就不带，业务服务只查有没有
  }
}

/** 业务服务的守护进程管道（WebSocket，带这段对话的工具令牌）；关闭码交给 onClosed，4409 是部署不支持 */
function pipeTransport(url, tokenOf, digest, onClosed) {
  let current
  return {
    async open(context) {
      const headers = { authorization: `Bearer ${tokenOf()}`, ...digest === undefined ? {} : { 'x-knowwork-environment-digest': digest } }
      const ws = new WebSocket(url, { headers })
      ws.binaryType = 'arraybuffer'
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true })
        ws.addEventListener('error', () => { onClosed(1011); reject(new Error('连不上执行环境的管道')) }, { once: true })
        ws.addEventListener('close', event => {
          onClosed(event.code)
          reject(new Error(`执行环境的管道被关掉：${event.code}`))
        }, { once: true })
        context.signal.addEventListener('abort', () => { ws.close(); reject(context.signal.reason) }, { once: true })
      })
      current = ws
      const input = new Readable({ read() {} })
      ws.addEventListener('message', event => input.push(Buffer.from(event.data)))
      const ended = new Promise(resolve => ws.addEventListener('close', event => {
        input.push(null)
        if (current === ws) current = undefined
        onClosed(event.code)
        resolve(new Error(`执行环境的管道关闭：${event.code}`))
      }, { once: true }))
      const output = new Writable({
        write(chunk, _encoding, callback) {
          try {
            ws.send(chunk)
            callback()
          } catch (error) {
            callback(error)
          }
        },
        final(callback) { ws.close(); callback() },
      })
      return { input, output, security: { kind: 'authenticated-transport' }, ended, close: () => ws.close() }
    },
    /** 主动断开（闲置、刷新占位符）；官方登记表下次调用自己重连 */
    disconnect() { current?.close() },
    get connected() { return current !== undefined },
  }
}

export function apply(ctx, config = {}) {
  const base = (config.baseUrl ?? process.env.KNOWWORK_SANDBOX_BASE_URL
    ?? 'http://127.0.0.1:8001/internal/extensions/sandbox').replace(/\/+$/, '')
  const url = `${base.replace(/^http/, 'ws')}/environment`
  const digest = daemonDigest()
  const idleMs = config.idleMs ?? DEFAULT_IDLE_MS
  const log = ctx.logger
  /** 根会话 id → { handle, dispose, transport, state, sessions, lastUsed, inflight, stale, retryAt } */
  const roots = new Map()
  let unavailable = false

  const handleOf = rootId => `session-${rootId}`
  const cwdOf = rootId => `/sessions/${rootId}`
  const definitionsOf = agent => ctx.tools.getAll(agent)

  function entryOf(root) {
    let entry = roots.get(root.id)
    if (entry !== undefined) return entry
    const handle = handleOf(root.id)
    // 令牌会续期：每次连接时取根会话此刻的那一份
    const transport = pipeTransport(url, () => getSession(root.id)?.toolAccess?.token ?? root.toolAccess?.token, digest,
      code => {
        if (code === UNAVAILABLE) {
          if (!unavailable) deploymentUnavailable()
        } else if (TRANSIENT.has(code)) {
          void fallBack(entry, root.id, `执行环境的管道建不起来（${code}）`)
        }
      })
    entry = {
      handle, transport, sessions: new Set(), state: 'idle', lastUsed: Date.now(), inflight: 0, stale: false, retryAt: 0,
      dispose: ctx.environments.register({ handle: ctx.environments.handle(handle), displayName: '会话容器' }, transport),
    }
    roots.set(root.id, entry)
    return entry
  }

  /** 这段对话不能走执行环境的原因：带只能进环境变量的凭据的技能已加载、有没声明执行环境的工具 */
  function blocker(root, agent) {
    const fallback = [...root.loadedSkills].find(skill => root.skillCatalog?.find(item => item.name === skill)?.envFallback)
    if (fallback !== undefined) return `技能 ${fallback} 的凭据要注入命令`
    const undeclared = definitionsOf(agent).filter(definition => definition.environment === undefined).map(d => d.name)
    return undeclared.length > 0 ? `工具没声明执行环境：${undeclared.slice(0, 5).join('、')}` : undefined
  }

  /**
   * 给这组会话都设上同一个选择。根会话设不上就抛（调用方据此留在老路）；子智能体的会话设不上（已结束、被摘出会话存储）
   * 就从这组去掉，不影响别的。
   */
  async function selectAll(entry, rootId, target) {
    for (const session of [...entry.sessions]) {
      try {
        await ctx.toolEnvironments.set(session, target)
      } catch (error) {
        if (session.id === rootId) throw error
        entry.sessions.delete(session)
        log.debug(`子会话 ${session.id} 设不上执行环境，去掉：${error?.message ?? error}`)
      }
    }
    log.info(`执行环境：${rootId} → ${target === undefined ? '老路' : entry.handle}`)
  }

  async function select(entry, root, agent) {
    const reason = blocker(root, agent)
    if (reason !== undefined) {
      entry.state = 'local'
      log.info(`会话 ${root.id} 走老路：${reason}`)
      return
    }
    entry.state = 'selecting'
    try {
      await selectAll(entry, root.id, { host: entry.handle, cwd: cwdOf(root.id) })
      entry.state = 'selected'
    } catch (error) {
      // 选不上（部署不支持、管道满了、容器起不来）：这一次留在老路；部署不支持就不再试，别的过一会儿再试
      await selectAll(entry, root.id, undefined).catch(() => {})
      entry.state = unavailable ? 'local' : 'idle'
      entry.retryAt = Date.now() + RETRY_MS
      if (!unavailable) log.warn(`会话 ${root.id} 选不上执行环境，先走老路：${error?.message ?? error}`)
    }
  }

  /** 部署不支持：之后只走老路；从会话日志恢复出来的选择也切回去 */
  function deploymentUnavailable() {
    unavailable = true
    log.info('业务服务不提供官方执行环境（沙箱镜像旧或关掉了），会话沙箱只走老路')
    for (const [rootId, entry] of roots) {
      if (entry.state === 'selected') void backToLocal(entry, { id: rootId }, '部署不支持官方执行环境')
    }
  }

  /** 这段对话以后都走老路。不抛错：调用方都是 void 调的 */
  async function backToLocal(entry, root, reason) {
    if (entry.state === 'local') return
    entry.state = 'local'
    await switchToLocal(entry, root.id, `会话 ${root.id} 切回老路：${reason}`)
  }

  /** 管道一时建不起来：已选中的先退回老路，过一会儿再选 */
  async function fallBack(entry, rootId, reason) {
    if (entry.state !== 'selected') return
    entry.state = 'idle'
    entry.retryAt = Date.now() + RETRY_MS
    await switchToLocal(entry, rootId, `会话 ${rootId} 先走老路：${reason}`)
  }

  async function switchToLocal(entry, rootId, message) {
    try {
      await selectAll(entry, rootId, undefined)
      log.info(message)
    } catch (error) {
      log.warn(`${message}；切换没成功：${error?.message ?? error}`)
    }
  }

  function bound(exec) {
    return definitionsOf(exec.agent).find(definition => definition.name === exec.name)?.environment === 'bound'
  }

  // 根会话建好（含恢复）就登记；子智能体记进它根会话的那组，根会话已选中就一起选上
  ctx.on('agent/created', ({ agent }) => {
    void (async () => {
      const root = await rootOf(agent.session)
      if (root === undefined) return
      const entry = entryOf(root)
      entry.sessions.add(agent.session)
      const restored = ctx.toolEnvironments.selectionOf(agent.session)
      if (restored?.host === entry.handle && entry.state === 'idle') entry.state = 'selected'
      if (entry.state === 'selected' && restored?.host !== entry.handle) {
        await ctx.toolEnvironments.set(agent.session, { host: entry.handle, cwd: cwdOf(root.id) })
      }
    })().catch(error => log.warn(`执行环境登记失败：${error?.message ?? error}`))
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (exec.agent === undefined || decision.kind === 'deny') return decision
    const root = resolveRootSession(exec.agent.session)
    const entry = root === undefined ? undefined : roots.get(root.id)
    if (entry === undefined || !bound(exec)) return decision
    entry.lastUsed = Date.now()
    if (entry.state === 'selected' && entry.stale && entry.inflight === 0) {
      // 这一次的执行还没发出去：断开后官方登记表为它重连，守护进程拿到最新的占位符
      entry.stale = false
      entry.transport.disconnect()
    } else if (entry.state === 'idle' && !unavailable && Date.now() >= entry.retryAt) {
      select(entry, root, exec.agent)  // 这一次照旧走老路，之后的走执行环境
        .catch(error => log.warn(`会话 ${root.id} 选执行环境出错：${error?.message ?? error}`))
    }
    return decision
  })

  // 数着在跑的调用：刷新占位符、闲置断开都只在没有调用在跑的时候断开
  ctx.on('tools/execute', async (exec, next) => {
    const root = exec.agent === undefined ? undefined : resolveRootSession(exec.agent.session)
    const entry = root === undefined ? undefined : roots.get(root.id)
    if (entry === undefined) return next()
    entry.inflight += 1
    try {
      return await next()
    } finally {
      entry.inflight -= 1
      entry.lastUsed = Date.now()
    }
  })

  ctx.effect(() => onSkillLoaded((root, skill) => {
    const entry = roots.get(root.id)
    if (entry === undefined) return
    if (skill.envFallback) void backToLocal(entry, root, `技能 ${skill.name} 的凭据要注入命令`)
    else if (skill.envProxied && entry.state === 'selected') entry.stale = true
  }))

  // 子智能体结束：它的会话随后被摘出会话存储，从所在那组去掉（根会话由下面的 onSessionDropped 整组收掉）
  ctx.on('agent/disposed', ({ agent }) => {
    const root = resolveRootSession(agent.session)
    if (root === undefined || root.id === agent.session.id) return
    roots.get(root.id)?.sessions.delete(agent.session)
  })

  ctx.effect(() => onSessionDropped(sessionId => {
    const entry = roots.get(sessionId)
    if (entry === undefined) return
    roots.delete(sessionId)
    entry.dispose()
  }))

  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = Date.now()
      for (const entry of roots.values()) {
        if (entry.transport.connected && entry.inflight === 0 && now - entry.lastUsed >= idleMs) entry.transport.disconnect()
      }
    }, Math.min(60_000, idleMs))
    timer.unref?.()
    return () => {
      clearInterval(timer)
      for (const entry of roots.values()) entry.dispose()
      roots.clear()
    }
  })
}
