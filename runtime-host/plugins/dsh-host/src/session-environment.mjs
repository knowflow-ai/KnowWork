/**
 * 每段对话的会话容器，作为一个 DSH 官方执行环境（dsh-environment）登记着。
 *
 * 服务端宿主的「本机」就是这段对话的容器：宿主的 ctx.fs（remote-fs.mjs）与 ctx.subprocess 的收集模式（remote-subprocess.mjs）
 * 都经官方登记表连进容器里的官方守护进程，官方 bash 与文件工具照本机的方式跑，只是落到容器里（同官方网页端组合里「本机」由挂哪个
 * ctx.fs、ctx.subprocess 决定）。不挂官方选主机（dsh-tool-environment）：它选的时候就要连进容器核对目录，做不到按需起容器。
 * 这里管每个根会话的那一个执行环境：
 *
 * - 登记（句柄 session-<根会话>）不连容器；第一次文件操作或命令时官方登记表才打开管道，业务服务这时才建容器。只问答的对话不起容器；
 *   子智能体按根会话找到同一个；
 * - 管道带这段对话的工具令牌、宿主这份守护进程的摘要（业务服务拿它比对容器里那份）、这段对话加载过的技能名（业务服务据此把这些技能的
 *   凭据放进守护进程的环境变量：代填的是占位符，其余的是真值，命令输出不打码）；
 * - 加载了带凭据的技能：没有调用在跑时断开，下次重连拿到新的环境变量；
 * - 闲置一段时间断开，容器照常空闲回收，官方登记表下次调用自己重连；会话从宿主里释放时注销；
 * - 部署不支持（业务服务以 4409 关管道：沙箱镜像旧、守护进程和宿主不是同一版）时调用照官方报环境连不上，这里在日志里写明原因。
 *
 * 登记表是全局服务，按会话的状态放在模块里（同 state.mjs），remote-fs、remote-subprocess 经 withSession 用它。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { getSession, onSessionDropped, onSkillLoaded } from './state.mjs'

export const name = 'knowwork-session-environment'

const UNAVAILABLE = 4409
const DEFAULT_IDLE_MS = 10 * 60_000

/** 根会话 id → { handle, dispose, transport, inflight, lastUsed, stale, root } */
const entries = new Map()

/** 宿主这份官方守护进程的摘要：业务服务拿它比对容器里那份，对不上（沙箱镜像和宿主不是同一版 DSH）就当部署不支持 */
function daemonDigest() {
  try {
    const lib = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-environment')))
    return createHash('sha256').update(readFileSync(join(lib, 'daemon.js'))).digest('hex')
  } catch {
    return undefined  // 找不到就不带，业务服务只查有没有
  }
}

const DIGEST = daemonDigest()

function pipeUrl() {
  const base = (process.env.KNOWWORK_SANDBOX_BASE_URL ?? 'http://127.0.0.1:8001/internal/extensions/sandbox').replace(/\/+$/, '')
  return `${base.replace(/^http/, 'ws')}/environment`
}

/** 加载过的技能名放进请求头：名字可能有中文，逐个转义后用逗号连起来 */
function skillsHeader(rootId) {
  const skills = [...(getSession(rootId)?.loadedSkills ?? [])]
  return skills.map(skill => encodeURIComponent(skill)).join(',')
}

/** 业务服务的守护进程管道（WebSocket）；令牌会续期，每次连接时取根会话此刻的那一份 */
function pipeTransport(rootId, log) {
  let current
  return {
    async open(context) {
      const token = getSession(rootId)?.toolAccess?.token
      if (token === undefined) throw new Error('这个会话没有可用的沙箱')
      const skills = skillsHeader(rootId)
      const headers = {
        authorization: `Bearer ${token}`,
        ...DIGEST === undefined ? {} : { 'x-knowwork-environment-digest': DIGEST },
        ...skills === '' ? {} : { 'x-knowwork-skills': skills },
      }
      const ws = new WebSocket(pipeUrl(), { headers })
      ws.binaryType = 'arraybuffer'
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true })
        ws.addEventListener('error', () => reject(new Error('连不上会话沙箱的管道')), { once: true })
        ws.addEventListener('close', event => {
          if (event.code === UNAVAILABLE) log.warn('业务服务不提供会话沙箱的执行环境：沙箱镜像旧，或和宿主不是同一版 DSH，请按升级说明更新沙箱镜像')
          reject(new Error(`会话沙箱的管道被关掉：${event.code}`))
        }, { once: true })
        context.signal.addEventListener('abort', () => { ws.close(); reject(context.signal.reason) }, { once: true })
      })
      current = ws
      const input = new Readable({ read() {} })
      ws.addEventListener('message', event => input.push(Buffer.from(event.data)))
      const ended = new Promise(resolve => ws.addEventListener('close', event => {
        input.push(null)
        if (current === ws) current = undefined
        resolve(new Error(`会话沙箱的管道关闭：${event.code}`))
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
    /** 主动断开（闲置、凭据变了）；官方登记表下次调用自己重连 */
    disconnect() { current?.close() },
    get connected() { return current !== undefined },
  }
}

let logger = { warn() {}, info() {} }

function entryOf(environments, rootId) {
  let entry = entries.get(rootId)
  if (entry !== undefined) return entry
  const handle = environments.handle(`session-${rootId}`)
  const transport = pipeTransport(rootId, logger)
  entry = {
    handle, transport, inflight: 0, lastUsed: Date.now(), stale: false,
    dispose: environments.register({ handle, displayName: '会话容器' }, transport),
  }
  entries.set(rootId, entry)
  return entry
}

/**
 * 用这个根会话的执行环境做一件事：按需登记，数着在跑的调用（凭据刷新、闲置断开都只在没有调用在跑时断开）。
 * @template T
 * @param {object} environments 官方登记表（ctx.environments）
 * @param {string} rootId 根会话 id
 * @param {(handle: unknown) => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function withSession(environments, rootId, run) {
  const entry = entryOf(environments, rootId)
  if (entry.stale && entry.inflight === 0) {
    entry.stale = false
    entry.transport.disconnect()  // 这次的运行还没发出去：登记表为它重连，守护进程拿到最新的环境变量
  }
  entry.inflight += 1
  entry.lastUsed = Date.now()
  try {
    return await run(entry.handle)
  } finally {
    entry.inflight -= 1
    entry.lastUsed = Date.now()
  }
}

/** 这个根会话的执行环境句柄（按需登记，不连容器） */
export function handleOf(environments, rootId) {
  return entryOf(environments, rootId).handle
}

export function apply(ctx, config = {}) {
  const idleMs = config.idleMs ?? DEFAULT_IDLE_MS
  logger = ctx.logger

  // 加载了带凭据的技能：环境变量要换（代填的占位符或要注入的真值），下一次没有调用在跑时断开重连
  ctx.effect(() => onSkillLoaded((root, skill) => {
    const entry = entries.get(root.id)
    if (entry === undefined || !(skill.envFallback || skill.envProxied)) return
    if (entry.inflight === 0) entry.transport.disconnect()
    else entry.stale = true
  }))

  ctx.effect(() => onSessionDropped(sessionId => {
    const entry = entries.get(sessionId)
    if (entry === undefined) return
    entries.delete(sessionId)
    entry.dispose()
  }))

  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = Date.now()
      for (const entry of entries.values()) {
        if (entry.transport.connected && entry.inflight === 0 && now - entry.lastUsed >= idleMs) entry.transport.disconnect()
      }
    }, Math.min(60_000, idleMs))
    timer.unref?.()
    return () => {
      clearInterval(timer)
      for (const entry of entries.values()) entry.dispose()
      entries.clear()
    }
  })
}
