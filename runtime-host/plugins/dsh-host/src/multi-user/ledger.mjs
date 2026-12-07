/**
 * 以前的属主账本文件（v0.1.6 以前）：DSH 数据目录下的一个 JSON 文件，{ <类型>: { <编号>: { workspaceId, userId } } }。
 * 现在账本是官方存储领域 knowwork_owners（owners.mjs），这里只剩读老文件、导入一次用。
 */

import { readFileSync } from 'node:fs'

/** @typedef {import('./caller.mjs').Owner} Owner */

/**
 * @param {string} path 老账本文件
 * @returns {Array<[kind: string, id: string, owner: Owner]> | undefined} 文件不在返回 undefined
 */
export function readLegacyLedger(path) {
  let data
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw new Error(`属主账本读不了：${path}`, { cause: error })
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return []
  return Object.entries(data).flatMap(([kind, byId]) => Object.entries(byId ?? {})
    .filter(([, owner]) => typeof owner?.workspaceId === 'string' && typeof owner?.userId === 'string')
    .map(([id, owner]) => [kind, id, owner]))
}
