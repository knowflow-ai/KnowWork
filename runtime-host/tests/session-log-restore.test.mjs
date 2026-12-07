/**
 * 写回会话日志（session-log-restore.mjs）：宿主的数据目录整个没了（K8s 上换了机器），业务服务把存着的根会话事件和会话头推回来，
 * 经官方持久化服务写回后照常续接，模型记得前文（实验时验证过的做法，这里固定下来）。
 */

import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { startHost, collectEvents, isTurnEndAfter } from './support/harness.mjs'

const ID = 'restore-1'
const SECRET = '青松三号'

/** 宿主数据目录里这段会话的官方日志（不压缩）：第一行会话头，其余是事件 */
function storedLog(home, sessionId) {
  const root = join(home, 'sessions')
  const project = readdirSync(root).find(dir => readdirSync(join(root, dir)).includes(sessionId))
  const lines = readFileSync(join(root, project, sessionId, 'session.v4.jsonl'), 'utf8').split('\n').filter(Boolean)
  return { header: JSON.parse(lines[0]), events: lines.slice(1).map(line => JSON.parse(line)) }
}

async function putLog(host, sessionId, header, events) {
  const body = [JSON.stringify({ header }), ...events.map(event => JSON.stringify(event))].join('\n') + '\n'
  const res = await fetch(`${host.base}/v1/sessions/${encodeURIComponent(sessionId)}/log`, {
    method: 'PUT', body, headers: { authorization: `Bearer ${host.token}`, 'content-type': 'application/x-ndjson' },
  })
  return { status: res.status, body: await res.json() }
}

let opened
let lost

before(async () => {
  // 第一个宿主：聊两轮（第一轮带一次工具调用），然后连同数据目录一起没了
  const first = await startHost({ sequence: ['tool_call_success', 'success', 'success'], toolName: 'kw_echo',
    toolArguments: JSON.stringify({ text: '回声测试' }), successText: '记住了' })
  try {
    opened = await first.call('POST', '/v1/sessions', { sessionId: ID })
    assert.equal(opened.status, 201)
    await first.call('POST', `/v1/sessions/${ID}/messages`, { text: `请记住暗号：${SECRET}` })
    await collectEvents(first, ID, isTurnEndAfter(`请记住暗号：${SECRET}`))
    await first.call('POST', `/v1/sessions/${ID}/messages`, { text: '第二轮随便聊聊' })
    await collectEvents(first, ID, isTurnEndAfter('第二轮随便聊聊'))
    await first.stop({ keepHome: true })  // 正常停下，批量写入窗口里的事件落盘后再读
    lost = storedLog(first.home, ID)
  } finally {
    await first.stop()
  }
})

test('建会话的响应带官方会话头', () => {
  // 内存里的会话头省略取默认值的字段（delegationDepth: 0），写进日志时官方补齐；写回后日志第一行一样见下一个测试
  for (const key of ['version', 'id', 'createdAt', 'cwd', 'isSeeded', 'agentPreset']) {
    assert.deepEqual(opened.body.header[key], lost.header[key], key)
  }
})

test('数据目录没了：写回业务服务那份后续接，模型记得前文；不合格的整份拒绝、什么都不写，已有的不覆盖', async () => {
  const host = await startHost({ sequence: ['success'], successText: '续上了' })
  try {
    const { header } = opened.body
    const gap = await putLog(host, ID, header, lost.events.filter(event => event.seq !== 3))
    assert.equal(gap.status, 400, JSON.stringify(gap.body))
    assert.equal(gap.body.error.code, 'invalid_log')
    const nothing = await host.call('POST', '/v1/sessions', { sessionId: ID, resume: true, policy: {} })
    assert.equal(nothing.status, 400, '不合格的日志写进去了一部分')

    const restored = await putLog(host, ID, header, lost.events)
    assert.equal(restored.status, 201, JSON.stringify(restored.body))
    assert.deepEqual(restored.body, { sessionId: ID, events: lost.events.length })
    assert.deepEqual(storedLog(host.home, ID), lost, '写回的日志和原来的不一样')
    const again = await putLog(host, ID, header, lost.events)
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'session_log_exists')

    const resumed = await host.call('POST', '/v1/sessions', { sessionId: ID, resume: true, policy: {} })
    assert.equal(resumed.status, 201, JSON.stringify(resumed.body))
    const busy = await putLog(host, ID, header, lost.events)
    assert.equal(busy.status, 409)
    assert.equal(busy.body.error.code, 'session_busy')

    await host.call('POST', `/v1/sessions/${ID}/messages`, { text: '第三轮：暗号是什么' })
    await collectEvents(host, ID, isTurnEndAfter('第三轮：暗号是什么'))
    const seen = JSON.stringify(host.llm.requests.at(-1)?.body?.messages ?? [])
    assert.ok(seen.includes(SECRET), '续接后模型没收到第一轮的暗号')
    assert.ok(seen.includes('回声测试'), '续接后模型没收到第一轮的工具调用')
    assert.ok(seen.includes('第二轮随便聊聊'), '续接后模型没收到第二轮')
  } finally {
    await host.stop()
  }
})

test('会话头的编号和路径里的对不上：拒绝', async () => {
  const host = await startHost({ sequence: ['success'] })
  try {
    const wrong = await putLog(host, 'restore-2', opened.body.header, lost.events)
    assert.equal(wrong.status, 400, JSON.stringify(wrong.body))
    assert.equal(wrong.body.error.code, 'invalid_log')
    const empty = await putLog(host, 'restore-2', undefined, [])
    assert.equal(empty.status, 400)
  } finally {
    await host.stop()
  }
})
