/**
 * 存到业务服务的官方存储后端（照 dsh-storage 0.4.0-rc.1 的后端约定 src/backend.ts 与 dsh-storage-json 的注册写法）。
 *
 * 为什么：官方定时任务的任务表、多用户适配层的属主账本是官方存储领域里的数据，官方后端只写宿主所在机器的盘。K8s 上宿主换了
 * 机器、每次重启都是空目录（宿主随便挪的前提），这些就没了。共享宿主把这两个领域路由到这里（host-bundle 的 storage-domain
 * routes，设了 KNOWWORK_HOST_STORAGE_BASE_URL 才路由），数据存业务服务的库，宿主的数据目录只剩缓存。
 * 一次性的试装宿主、桌面端本机宿主不设，照旧存本地。
 *
 * - 业务服务内部端口 /internal/host/v1/storage/<单元>，宿主令牌；单元整份读、按条写删、写全局，业务服务一个事务落库后才回；
 * - 打开单元时业务服务连不上（它比宿主晚起、正在重启）就一直退避重试，后端关闭时放弃；写失败（网络断）重试几次，
 *   都失败就按约定报 unknown-state（写到没写到不确定，领域隔离到重开）；
 * - 业务服务那边还没有这个单元、本机有官方 JSON 后端留下的老数据（单机升级上来的）：用官方 JsonStorageBackend 读出来，
 *   整份导进去（业务服务那边已有就不导），本机的改名留底，以后不再读；
 * - 业务服务存的是旧格式、官方又不认的：有登记的转换（storage-upgrades.mjs）就转好整份换掉再打开，没有才报 version-mismatch。
 *   放在这里而不是业务服务的数据库迁移：升级时旧宿主可能还在写，迁移转完会被它写回旧版；宿主打开单元时只有它自己在写；
 * - 同一时间只有一个宿主写（K8s 上宿主一个副本、先停后起），并发写的顺序由领域层保证（每个单元一条写入链）。
 */

import { hostAccess } from './host-access.mjs'
import { existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { StorageError, UNIT_NAME_RE, storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { upgradeUnit } from './storage-upgrades.mjs'

export const name = 'knowwork-remote-storage'
export const inject = ['storage']
export const BACKEND = 'knowwork'

export const Config = z.object({
  baseUrl: z.string().description('业务服务内部端口上宿主接口的前缀（…/internal/host/v1）；空时这个后端不注册'),
  importRoot: z.string().description('官方 JSON 后端的根目录：业务服务那边没有某个单元时从这里导入老数据'),
})

const OPEN_DELAYS_MS = [1_000, 2_000, 5_000, 10_000]
const WRITE_ATTEMPTS = 3
const REQUEST_TIMEOUT_MS = 30_000

class HttpRefusal extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    // 已经中止的信号不会再发 abort：先看一眼，不然关闭发生在两次重试之间时会一直重试下去
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  })
}

/** 一次请求：2xx 返回 JSON（404 返回 undefined），其余 HTTP 错误抛 HttpRefusal（业务服务没接受，不重试），网络错误原样抛 */
async function request(baseUrl, token, method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    redirect: 'error',
    headers: { ...await hostAccess.headers(), authorization: `Bearer ${token}`, ...body === undefined ? {} : { 'content-type': 'application/json' } },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (res.status === 404 && method === 'GET') return undefined
  const text = await res.text()
  if (!res.ok) throw new HttpRefusal(res.status, `业务服务拒绝了存储请求 ${method} ${path}：HTTP ${res.status} ${text.slice(0, 200)}`)
  return text.length === 0 ? {} : JSON.parse(text)
}

function accepted(descriptor, version) {
  return version === descriptor.version || (descriptor.compatibleVersions ?? []).includes(version)
}

/** 官方 JSON 后端在本机留下的这个单元：单文件 <root>/<name>.json，或按记录分文件的 <root>/<name>/ */
function localPaths(root, unitName) {
  return [join(root, `${unitName}.json`), join(root, unitName)].filter(path => existsSync(path))
}

class RemoteUnit {
  constructor(backend, descriptor) {
    this.backend = backend
    this.descriptor = descriptor
    this.closed = false
    this.path = `/storage/${descriptor.name}`
  }

  check(table) {
    if (this.closed) throw new StorageError('closed', `单元 ${this.descriptor.name} 已关闭`)
    if (table !== undefined && !this.descriptor.tables.includes(table)) {
      throw new Error(`单元 ${this.descriptor.name} 没有声明表 ${table}`)
    }
  }

  async loadAll() {
    this.check()
    const unit = await this.backend.read(this.descriptor)
    return { tables: unit?.tables ?? {}, global: unit?.global ?? null }
  }

  async putRecord(table, key, value) {
    this.check(table)
    await this.backend.write('PUT', `${this.path}/record`, { table, key, value, version: this.descriptor.version })
  }

  async deleteRecord(table, key) {
    await this.deleteRecords(table, [key])
  }

  async deleteRecords(table, keys) {
    this.check(table)
    if (keys.length === 0) return
    await this.backend.write('POST', `${this.path}/delete`, { table, keys: [...new Set(keys)], version: this.descriptor.version })
  }

  async setGlobal(value) {
    this.check()
    if (!this.descriptor.hasGlobal) throw new Error(`单元 ${this.descriptor.name} 没有声明全局值`)
    await this.backend.write('PUT', `${this.path}/global`, { value, version: this.descriptor.version })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.backend.units.delete(this.descriptor.name)
  }
}

export class RemoteStorageBackend {
  /** @param {{ baseUrl: string, importRoot?: string, token: string, log?: { warn: Function, info: Function } }} options */
  constructor({ baseUrl, importRoot, token, log }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.importRoot = importRoot
    this.token = token
    this.log = log ?? { warn: () => {}, info: () => {} }
    this.units = new Map()
    this.stopping = new AbortController()
    this.kv = { open: descriptor => this.open(descriptor) }
  }

  async open(descriptor) {
    for (const value of [descriptor.name, ...descriptor.tables]) {
      if (!UNIT_NAME_RE.test(value)) throw new Error(`单元名、表名不合规：${value}`)
    }
    if (this.units.has(descriptor.name)) throw new Error(`单元 ${descriptor.name} 已经打开，没关就又打开`)
    const unit = new RemoteUnit(this, descriptor)
    this.units.set(descriptor.name, unit)
    try {
      if (await this.read(descriptor, { patient: true }) === undefined) await this.importLocal(descriptor)
      return unit
    } catch (error) {
      this.units.delete(descriptor.name)
      throw error
    }
  }

  /** 整个单元；业务服务那边没有返回 undefined。patient：连不上就一直退避重试（打开时），直到后端关闭 */
  async read(descriptor, { patient = false } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      if (this.stopping.signal.aborted) throw new StorageError('closed', `后端已关闭：${descriptor.name}`)
      try {
        const unit = await request(this.baseUrl, this.token, 'GET', `/storage/${descriptor.name}`)
        if (unit !== undefined && !accepted(descriptor, unit.version)) {
          const upgraded = upgradeUnit(descriptor.name, unit, descriptor.version)
          if (upgraded !== undefined) {
            await request(this.baseUrl, this.token, 'PUT', `/storage/${descriptor.name}?replaces=${unit.version}`, upgraded)
            this.log.info('storage unit %s: upgraded from version %d to %d', descriptor.name, unit.version, upgraded.version)
            return upgraded
          }
          throw new StorageError('version-mismatch', `业务服务存的单元 ${descriptor.name} 是第 ${unit.version} 版，这个宿主认 ${descriptor.version}`)
        }
        return unit
      } catch (error) {
        if (!patient || error instanceof StorageError || error instanceof HttpRefusal) throw error
        const delay = OPEN_DELAYS_MS[Math.min(attempt, OPEN_DELAYS_MS.length - 1)]
        this.log.warn('storage unit %s: business server unreachable (%s), retry in %ds', descriptor.name,
          error instanceof Error ? error.message : String(error), delay / 1000)
        try {
          await sleep(delay, this.stopping.signal)
        } catch {
          throw new StorageError('closed', `后端已关闭，没再等业务服务：${descriptor.name}`)
        }
      }
    }
  }

  /** 写：网络断了重试（写都是幂等的：按键覆盖、按键删）；都失败报 unknown-state。业务服务拒绝的不重试 */
  async write(method, path, body) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await request(this.baseUrl, this.token, method, path, body)
        return
      } catch (error) {
        if (error instanceof HttpRefusal) throw error
        if (attempt >= WRITE_ATTEMPTS) {
          throw new StorageError('unknown-state', `写业务服务失败，不确定写没写进去：${path}`, { cause: error })
        }
        await sleep(500 * attempt, this.stopping.signal).catch(() => {
          throw new StorageError('closed', `后端已关闭：${path}`)
        })
      }
    }
  }

  /** 业务服务那边还没有：本机有官方 JSON 后端的老数据就整份导进去（那边已有就不导），本机的改名留底 */
  async importLocal(descriptor) {
    if (this.importRoot === undefined) return
    const paths = localPaths(this.importRoot, descriptor.name)
    if (paths.length === 0) return
    const local = new JsonStorageBackend(this.importRoot)
    let snapshot
    try {
      const unit = await local.kv.open(descriptor)
      snapshot = await unit.loadAll()
      await unit.close()
    } finally {
      await local.close()
    }
    const records = Object.values(snapshot.tables).reduce((sum, rows) => sum + Object.keys(rows).length, 0)
    try {
      await request(this.baseUrl, this.token, 'PUT', `/storage/${descriptor.name}`,
        { version: descriptor.version, global: snapshot.global, tables: snapshot.tables })
    } catch (error) {
      if (!(error instanceof HttpRefusal && error.status === 409)) throw error
      this.log.warn('storage unit %s: the business server already has it; local copy not imported', descriptor.name)
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    for (const path of paths) renameSync(path, `${path}.imported-${stamp}`)
    this.log.info('storage unit %s: imported %d local records into the business server', descriptor.name, records)
  }

  async close() {
    this.stopping.abort(new StorageError('closed', '后端已关闭'))
    await Promise.all([...this.units.values()].map(unit => unit.close()))
  }
}

export function apply(ctx, config) {
  const token = process.env.KNOWWORK_HOST_TOKEN ?? ''
  if (!config.baseUrl) return  // 没配：这个宿主的领域都存本地（试装宿主、测试）
  if (token.length === 0) throw new Error('knowwork-remote-storage 要宿主令牌 KNOWWORK_HOST_TOKEN')
  const log = ctx.logger
  const backend = new RemoteStorageBackend({ baseUrl: config.baseUrl, importRoot: config.importRoot, token,
    log: { warn: (...args) => log.warn(...args), info: (...args) => log.info(...args) } })
  ctx.effect(() => {
    const unregister = ctx.storage.backend.register(BACKEND, backend)
    return async () => {
      unregister()
      await backend.close()
    }
  })
  ctx.provide(storageBackendServiceKey(BACKEND), backend)
}
