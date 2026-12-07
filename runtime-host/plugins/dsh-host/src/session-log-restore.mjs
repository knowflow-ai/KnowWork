/**
 * 写回会话日志：宿主的会话日志没了（K8s 上宿主换了机器、单机丢了数据卷）时，业务服务把它存着的那份根会话事件和会话头推回来，
 * 这里经官方持久化服务（dsh-session-persistence 0.2.3-alpha.2 的 ctx.sessionPersistence）的公开接口写回，之后业务服务照常以
 * 续接方式打开。业务服务那份就是宿主事件流推出去的官方事件，按官方序号一行一条存着。
 *
 * - 先用官方导出的校验函数把整份过一遍：会话头、编号对得上、序号从 0 连续、事件类型与格式、内容能无损序列化。
 *   不合格整份拒绝、什么都不写：官方没有删会话的接口，写到一半就收不回，下次续接会拿到半份历史；
 * - 合格了 create → 分批 append → flush → close；会话已经有日志的拒绝（不覆盖，宿主上的那份更新）；
 * - 请求体是 NDJSON：第一行 {"header": 会话头}，之后每行一个事件。校验要看全部，所以整份读进内存再写。
 */

import { createInterface } from 'node:readline'
import {
  assertContiguous,
  assertStoredId,
  materializeAppendBatch,
  materializeCreateHeader,
  SessionAlreadyExistsError,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'
import { HostError as HttpError } from './intake.mjs'

/** 一次 append 的条数：一批一次落盘，几千条的长对话几十批 */
export const APPEND_BATCH = 200

const invalid = message => new HttpError(400, 'invalid_log', message)

/**
 * 读 NDJSON 请求体：第一行会话头，其余每行一个事件。
 * @param {AsyncIterable<string | Buffer>} body
 * @returns {Promise<{ header: object, events: object[] }>}
 */
export async function readLog(body) {
  let header
  const events = []
  for await (const line of createInterface({ input: body, crlfDelay: Infinity })) {
    if (line.trim().length === 0) continue
    let value
    try {
      value = JSON.parse(line)
    } catch {
      throw invalid(`第 ${events.length + (header === undefined ? 1 : 2)} 行不是 JSON`)
    }
    if (header === undefined) {
      if (value === null || typeof value !== 'object' || value.header === null || typeof value.header !== 'object') {
        throw invalid('第一行要是 {"header": 会话头}')
      }
      header = value.header
    } else {
      events.push(value)
    }
  }
  if (header === undefined) throw invalid('请求体是空的')
  return { header, events }
}

/** 官方的存储校验：不合格的抛 400，消息带官方的原因 */
function checked(sessionId, header, events) {
  try {
    const meta = materializeCreateHeader(header)
    assertStoredId(sessionId, meta)
    assertContiguous(sessionId, events, 0)
    return { meta, events: validateStoredEvents(meta, materializeAppendBatch(events).slice()) }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw invalid(`会话日志不合格：${error instanceof Error ? error.message : String(error)}`.slice(0, 500))
  }
}

/**
 * 把读好的会话日志写回官方存储。
 * @param {object} persistence 官方的 ctx.sessionPersistence
 * @param {string} sessionId
 * @param {{ header: object, events: object[] }} log
 * @returns {Promise<{ sessionId: string, events: number }>}
 */
export async function restoreLog(persistence, sessionId, log) {
  const { meta, events } = checked(sessionId, log.header, log.events)
  // 官方的 stat：不存在返回 undefined
  if (await persistence.stat(sessionId) !== undefined) {
    throw new HttpError(409, 'session_log_exists', `宿主上已经有这段会话的日志：${sessionId}`)
  }
  let handle
  try {
    handle = await persistence.create(meta)
  } catch (error) {
    if (error instanceof SessionAlreadyExistsError) {
      throw new HttpError(409, 'session_log_exists', `宿主上已经有这段会话的日志：${sessionId}`)
    }
    throw error
  }
  try {
    for (let at = 0; at < events.length; at += APPEND_BATCH) await handle.append(events.slice(at, at + APPEND_BATCH))
    await handle.flush()
  } finally {
    await handle.close()
  }
  return { sessionId, events: events.length }
}
