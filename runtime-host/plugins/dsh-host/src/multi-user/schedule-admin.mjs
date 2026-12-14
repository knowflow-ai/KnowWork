/**
 * 定时任务的管理接口（宿主 HTTP 的 /v1/schedules/…，http-host.mjs 转过来，宿主令牌）：业务服务替人看自己的任务、立即运行、
 * 暂停、恢复、删除（使用端「定时任务」页，2026-12-11 起）。照个人助理（im-admin.mjs）的做法：宿主按业务服务传来的属主，
 * 以这个人为调用者（caller.mjs 的 runAsOwner）调官方 ScheduleService（@deepseek-ai/dsh-schedule 0.2.3-alpha.4 的
 * list、run、edit），多用户适配层（schedule.mjs）的归属规则照常生效：列表只有他的，别人的按官方「找不到」。官方逻辑不改；
 * 谁能看谁的由业务服务判（只给本人），宿主不判。新建、改规则不在这里：在对话里让智能体做。
 *
 * - GET    /v1/schedules?workspaceId=&userId=          列出（官方 list，一次取满 500 条）
 * - POST   /v1/schedules/{id}/run     body {owner}     立即运行一次（官方 run）
 * - POST   /v1/schedules/{id}/pause   body {owner}     暂停（官方 edit 的 active=false）
 * - POST   /v1/schedules/{id}/resume  body {owner}     恢复（官方 edit 的 active=true）
 * - DELETE /v1/schedules/{id}?workspaceId=&userId=     删除（官方 edit 的 delete）
 * 官方的「找不到」回 404，「正在执行」「改动冲突」回 409，按宿主错误的格式（error.code 是官方的 code）。
 */

import { HostError } from '../intake.mjs'
import { runAsOwner } from './caller.mjs'

const OWNER_ID_RE = /^[A-Za-z0-9_.\-]{1,64}$/
// 官方的任务编号是 schedule-<uuid>
const TASK_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const MAX_LIST = 500
// 官方没办成的结果（不是异常）：照宿主错误的格式回，业务服务按 code 翻译
const MISSES = {
  schedule_not_found: [404, '任务不存在'],
  schedule_execution_pending: [409, '这个任务正在执行，等它跑完再操作'],
  schedule_conflict: [409, '任务刚被改过，请刷新再试'],
}

function ownerOf(value) {
  const workspaceId = typeof value?.workspaceId === 'string' ? value.workspaceId : ''
  const userId = typeof value?.userId === 'string' ? value.userId : ''
  if (!OWNER_ID_RE.test(workspaceId) || !OWNER_ID_RE.test(userId)) {
    throw new HostError(400, 'invalid_request', 'owner 要有 workspaceId 和 userId')
  }
  return { workspaceId, userId }
}

/** 官方结果：带 code 的是没办成（找不到、正在执行、冲突），别的照原样 */
function answer(result) {
  const miss = typeof result?.code === 'string' ? MISSES[result.code] : undefined
  if (miss !== undefined) throw new HostError(miss[0], result.code, miss[1])
  return [200, result]
}

export function createScheduleAdmin(ctx) {
  const service = () => {
    const schedule = ctx.get('schedule')
    if (schedule === undefined) throw new HostError(503, 'schedule_unavailable', '宿主没有挂定时任务')
    return schedule
  }

  async function handle(method, path, query, body) {
    if (method === 'GET' && path === '/v1/schedules') {
      const owner = ownerOf({ workspaceId: query.get('workspaceId'), userId: query.get('userId') })
      const page = await runAsOwner(owner, () => service().list({ limit: MAX_LIST }))
      return [200, { items: page.items, total: page.total }]
    }
    const match = /^\/v1\/schedules\/([^/]+)(?:\/(run|pause|resume))?$/.exec(path)
    if (match === null) throw new HostError(404, 'not_found', '路径不存在')
    const id = decodeURIComponent(match[1])
    if (!TASK_ID_RE.test(id)) throw new HostError(400, 'invalid_request', '任务编号不合法')
    if (match[2] === undefined && method === 'DELETE') {
      const owner = ownerOf({ workspaceId: query.get('workspaceId'), userId: query.get('userId') })
      return answer(await runAsOwner(owner, () => service().edit({ id, action: 'delete' })))
    }
    if (match[2] !== undefined && method === 'POST') {
      const owner = ownerOf((await body())?.owner)
      if (match[2] === 'run') return answer(await runAsOwner(owner, () => service().run({ id })))
      const active = match[2] === 'resume'
      return answer(await runAsOwner(owner, () => service().edit({ id, action: 'update', patch: { active } })))
    }
    throw new HostError(405, 'method_not_allowed', '不支持的操作')
  }

  return { handle }
}
