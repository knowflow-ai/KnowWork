/**
 * 归档前问在跑的工作、停掉在跑的工作、删对话时忘掉会话：用真实 DSH 组合加官方模拟模型服务。
 * 在跑的工作由官方各家自己答（官方 workspace/session-activity、workspace/session-stop 这对事件），宿主只派发。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'

const isRunning = f => (f.kind === 'agent/status' && f.data.status === 'running') || (f.kind === 'session/event' && f.data?.type === 'turn/start')
const turnEndReason = frames => frames.filter(f => f.kind === 'session/event').map(f => f.data)
  .filter(e => e.type === 'turn/end').at(-1)?.data?.reason?.kind

test('在跑的这一轮由官方报成 turn，停掉后这一轮按用户停止结束、不再报', async () => {
  const host = await startHost({ sequence: ['slow_success'], chunkDelayMs: 300 })
  try {
    assert.equal((await host.call('POST', '/v1/sessions', { sessionId: 'act-1' })).status, 201)
    assert.deepEqual((await host.call('GET', '/v1/sessions/act-1/activity')).body, { activity: [] }, '没在跑时没有工作')

    await host.call('POST', '/v1/sessions/act-1/messages', { text: '慢慢回答' })
    const started = await collectEvents(host, 'act-1', isRunning)
    const running = await host.call('GET', '/v1/sessions/act-1/activity')
    assert.equal(running.status, 200)
    assert.deepEqual(running.body.activity.map(entry => entry.kind), ['turn'])

    const stopped = await host.call('POST', '/v1/sessions/act-1/stop-activity')
    assert.deepEqual([stopped.status, stopped.body], [200, { stopped: true }])
    const ended = await collectEvents(host, 'act-1', isTurnEnd, { after: started.positions })
    assert.equal(turnEndReason(ended), 'aborted', '停掉的这一轮同用户点停止（官方 aborted），之后取消归档还能接着聊')
    assert.deepEqual((await host.call('GET', '/v1/sessions/act-1/activity')).body, { activity: [] })
  } finally {
    await host.stop()
  }
})

test('宿主上没开着的会话也能问、能停：没有工作，不报会话不存在', async () => {
  const host = await startHost({ sequence: ['success'] })
  try {
    assert.deepEqual((await host.call('GET', '/v1/sessions/never-opened/activity')).body, { activity: [] })
    assert.deepEqual((await host.call('POST', '/v1/sessions/never-opened/stop-activity')).body, { stopped: true })
  } finally {
    await host.stop()
  }
})

test('忘掉会话：开着的当场从宿主上收掉，没开着的也照样答应', async () => {
  const host = await startHost({ sequence: ['success'] })
  try {
    assert.equal((await host.call('POST', '/v1/sessions', { sessionId: 'fg-1' })).status, 201)
    const forgotten = await host.call('POST', '/v1/sessions/fg-1/forget')
    assert.equal(forgotten.status, 200)
    assert.equal((await host.call('GET', '/v1/sessions/fg-1')).status, 404, '忘掉后宿主上不再有这段会话')
    assert.equal((await host.call('POST', '/v1/sessions/fg-1/forget')).status, 200, '再忘一次不报错')
    assert.equal((await host.call('POST', '/v1/sessions/never-opened/forget')).status, 200)
  } finally {
    await host.stop()
  }
})
