/**
 * 多用户适配层的入口：属主服务 `knowworkOwners`。所有属主级插件的适配（定时任务，以后的同类插件）共用它：
 * - 工具执行时设上调用者（caller.mjs）；
 * - 属主账本：属主级资源归哪个空间的哪个人；建资源的那段对话归谁也记一笔——到点激活时宿主上
 *   可能已经没有这段对话（空闲释放、宿主重启），业务服务按空间查对话（行级安全），要靠这一笔知道是哪个空间。
 * 用 owned-service 适配的服务自动依赖它，配置里放在这类插件前面。
 *
 * 账本是官方存储领域 knowwork_owners（照官方定时任务的任务表同一种存法，一张 owners 表，键「类型:编号」）。共享宿主把它和
 * 定时任务一起路由到业务服务（remote-storage.mjs，宿主换机器、重启都不丢），其余宿主存本地。以前是 DSH 数据目录下的一个
 * JSON 文件（ledger.mjs），打开时把里面领域还没有的条目导进来一次，原文件改名留底。
 */

import { renameSync } from 'node:fs'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z as zod } from 'zod'
import { getSession } from '../state.mjs'
import { trackCallers } from './caller.mjs'
import { readLegacyLedger } from './ledger.mjs'

const SESSION = 'session'

export const ownersDomain = defineDomain({
  name: 'knowwork_owners',
  version: 1,
  tables: { owners: domainTable(zod.object({ workspaceId: zod.string().min(1), userId: zod.string().min(1) })) },
})

const keyOf = (kind, id) => `${kind}:${id}`
const ownerRecord = owner => ({ workspaceId: owner.workspaceId, userId: owner.userId })

/** 老账本文件里领域还没有的条目导进来，原文件改名留底（导过的再来一次什么也不做） */
async function importLegacy(table, path, log) {
  const entries = path ? readLegacyLedger(path) : undefined
  if (entries === undefined) return
  let added = 0
  for (const [kind, id, owner] of entries) {
    if (table.get(keyOf(kind, id)) !== undefined) continue
    await table.put(keyOf(kind, id), ownerRecord(owner))
    added += 1
  }
  renameSync(path, `${path}.imported-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  log.info('owner ledger: imported %d entries from %s', added, path)
}

export default class KnowWorkOwners extends Service {
  static inject = ['storageDomain']
  static Config = z.object({
    ledgerPath: z.string().description('以前的属主账本文件（DSH 数据目录下）：打开时导入一次'),
  })

  /** @param {import('@deepseek-ai/cordis').Context} ctx @param {{ ledgerPath?: string }} config */
  constructor(ctx, config) {
    super(ctx, 'knowworkOwners')
    trackCallers(ctx)
    this.ready = ctx.storageDomain.open(ownersDomain).then(async domain => {
      const table = domain.table('owners')
      try {
        await importLegacy(table, config.ledgerPath, ctx.logger)
      } catch (error) {
        await domain.close()
        throw error
      }
      return { domain, table }
    })
    this.ready.catch(error => ctx.logger.warn('owner ledger unavailable: %s', error instanceof Error ? error.message : String(error)))
    // 不等领域打开就登记释放：领域要等业务服务（共享宿主），不能让插件树就绪也跟着等
    ctx.effect(() => async () => {
      const opened = await this.ready.catch(() => undefined)
      await opened?.domain.close()
    })
  }

  /** @returns {Promise<import('./caller.mjs').Owner | undefined>} */
  async ownerOf(kind, id) {
    const { table } = await this.ready
    return table.get(keyOf(kind, id))
  }

  /** 调用者建了一个属主级资源：资源和发起它的对话都记到调用者名下。 */
  async claim(kind, id, caller) {
    const { table } = await this.ready
    await table.put(keyOf(kind, id), ownerRecord(caller.owner))
    if (table.get(keyOf(SESSION, caller.sessionId)) === undefined) {
      await table.put(keyOf(SESSION, caller.sessionId), ownerRecord(caller.owner))
    }
  }

  /** 业务服务替某人建的属主级资源（个人助理的机器人）：没有发起它的对话，只记资源归谁。 */
  async assign(kind, id, owner) {
    const { table } = await this.ready
    await table.put(keyOf(kind, id), ownerRecord(owner))
  }

  /** 资源删了，账本里的那一笔也删掉；返回原来有没有。 */
  async release(kind, id) {
    const { table } = await this.ready
    return await table.delete(keyOf(kind, id))
  }

  /** 某一种资源的全部：[[编号, 属主], …]（按空间、按人列个人助理的机器人用）。 */
  async owned(kind) {
    const { table } = await this.ready
    const prefix = `${kind}:`
    return [...table.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, owner]) => [key.slice(prefix.length), owner])
  }

  /** 一段对话的属主：宿主上开着就取会话状态里的，否则取账本里记的；都没有是 undefined。 */
  async sessionOwner(sessionId) {
    const live = getSession(sessionId)?.owner
    if (live !== undefined) return live
    const { table } = await this.ready
    return table.get(keyOf(SESSION, sessionId))
  }
}

export const name = 'knowwork-owners'
