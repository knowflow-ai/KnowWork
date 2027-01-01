/**
 * 宿主的官方凭据服务：引用照官方本地提供方，记录存业务服务。
 *
 * 官方凭据服务（dsh-credentials 0.4.0-rc.1）一个宿主只能有一个提供方，管两种键：
 * - 引用（credentialRef，环境变量名）：模型网关的短期令牌、开发与测试时从环境变量读的模型密钥。照官方本地提供方
 *   （dsh-credentials-local）放在宿主私有目录的文件里，部署时那是内存盘，丢了业务服务会重发；
 * - 记录（credentialKey，`<范围>/<id>`）：官方 IM 接入服务把机器人密钥存成记录 `im-connector/<机器人 id>`。宿主一重启内存盘就
 *   清空，机器人就连不上了，所以设了 recordsBaseUrl 时记录存到业务服务的库（host_credentials/，加密存）。
 *
 * 官方给这类存储后端留的接口就是提供方类：这里继承官方本地提供方，只改记录的五个方法，引用那一半原样继承（同多用户适配层改写
 * 官方服务的做法，官方逻辑不改）。没设 recordsBaseUrl（一次性的试装宿主、测试）时整个照官方本地提供方。
 * - modifyRecord 是官方唯一的写法：读、改、写要排他。业务服务按读到的版本比较后写，别人先改了回 409，这里重读、重新交给 mutate；
 * - 同一个键在本进程里排队，少撞几次；
 * - 业务服务连不上时照官方约定把错误抛给调用方（接入服务记成机器人起不来，下次再试）。
 */

import { hostAccess } from './host-access.mjs'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { parseCredentialKey } from '@deepseek-ai/dsh-credentials'
import z from '@deepseek-ai/schemastery'

const WRITE_ATTEMPTS = 5
const REQUEST_TIMEOUT_MS = 30_000

class Conflict extends Error {}

export default class KnowworkCredentialProvider extends LocalCredentialProvider {
  static Config = z.intersect([
    LocalCredentialProvider.Config,
    z.object({
      recordsBaseUrl: z.string().default('').description('业务服务内部端口上宿主接口的前缀（…/internal/host/v1）；空时记录也存本地'),
    }),
  ])

  constructor(ctx, config) {
    super(ctx, config)
    const base = String(config.recordsBaseUrl ?? '').replace(/\/+$/, '')
    this.recordsUrl = base === '' ? '' : `${base}/credentials/records`
    this.queues = new Map()
  }

  get remote() {
    return this.recordsUrl !== ''
  }

  async request(method, path, body) {
    const token = process.env.KNOWWORK_HOST_TOKEN ?? ''
    if (token.length === 0) throw new Error('凭据记录存业务服务要宿主令牌 KNOWWORK_HOST_TOKEN')
    const response = await fetch(`${this.recordsUrl}${path}`, {
      method,
      redirect: 'error',
      headers: { ...await hostAccess.headers(), authorization: `Bearer ${token}`, ...body === undefined ? {} : { 'content-type': 'application/json' } },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.status === 404 && method === 'GET') return undefined
    if (response.status === 409) throw new Conflict()
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({})))?.detail
      throw new Error(`业务服务没收下凭据记录（${response.status}）：${typeof detail === 'string' ? detail : JSON.stringify(detail ?? '')}`)
    }
    return await response.json()
  }

  /** 同一个键的读改写排队（不同键互不等） */
  serial(key, task) {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.catch(() => {})
    this.queues.set(key, tail)
    void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key) })
    return run
  }

  async stored(key) {
    return await this.request('GET', `/${key}`)
  }

  readRecord(key) {
    if (!this.remote) return super.readRecord(key)
    return this.stored(key).then(found => found?.record)
  }

  async describeRecord(key) {
    if (!this.remote) return await super.describeRecord(key)
    const found = await this.stored(key)
    return found === undefined ? { configured: false, writable: true } : { configured: true, kind: found.record.kind, writable: true }
  }

  async listRecords() {
    if (!this.remote) return await super.listRecords()
    const entries = await this.request('GET', '')
    return entries.map(entry => ({ key: parseCredentialKey(entry.key), kind: entry.kind }))
  }

  modifyRecord(key, mutate) {
    if (!this.remote) return super.modifyRecord(key, mutate)
    return this.serial(key, async () => {
      for (let attempt = 1; ; attempt += 1) {
        const found = await this.stored(key)
        const next = await mutate(found?.record)
        if (next === undefined) return found?.record
        try {
          await this.request('PUT', `/${key}`, { record: next, version: found?.version ?? null })
        } catch (error) {
          if (!(error instanceof Conflict)) throw error
          if (attempt >= WRITE_ATTEMPTS) throw new Error(`凭据记录 ${key} 一直有别人在改，${WRITE_ATTEMPTS} 次都没写进去`)
          continue
        }
        this.notifyRecordUpdated(key)
        return next
      }
    })
  }

  deleteRecord(key) {
    if (!this.remote) return super.deleteRecord(key)
    return this.serial(key, async () => {
      const { deleted } = await this.request('DELETE', `/${key}`)
      if (deleted) this.notifyRecordUpdated(key)
    })
  }
}
