/**
 * 事件流按来源与官方会话日志的序号续读（http-host.mjs 的 streamEvents）：宿主重启后位置照旧有效，只换实例号；
 * 积压之后给一帧此刻的 Agent 状态；位置参数不合规整个拒绝。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startHost, collectEvents, isTurnEnd, isTurnEndAfter } from './support/harness.mjs'

const instanceOf = frames => frames.find(f => f.kind === 'host/instance')?.data?.instance
const isStatus = frame => frame.kind === 'agent/status'
const durable = frames => frames.filter(f => f.epoch !== 'live')

test('宿主重启后从原来的官方序号接着读：已收到的不重发，实例号变了', async () => {
  const first = await startHost({ sequence: ['success'], successText: '第一轮回答' })
  let second
  try {
    await first.call('POST', '/v1/sessions', { sessionId: 'resume-1' })
    await first.call('POST', '/v1/sessions/resume-1/messages', { text: '第一句' })
    const before = await collectEvents(first, 'resume-1', isTurnEnd)
    assert.ok(before.every(f => f.epoch === 'live' || f.epoch === 'host'), '根会话的事件来源是 host')
    const seen = before.positions.get('host')
    assert.ok(Number.isSafeInteger(seen) && seen > 0)
    await first.stop({ keepHome: true })

    second = await startHost({ sequence: ['success'], successText: '重启后的回答' }, {}, { home: first.home })
    const resumed = await second.call('POST', '/v1/sessions', { sessionId: 'resume-1', resume: true, policy: {} })
    assert.equal(resumed.status, 201, JSON.stringify(resumed.body))

    // 接着读：开头是新的实例号，积压里只有重启后的（恢复时官方可能补的），最后是此刻的状态
    const caught = await collectEvents(second, 'resume-1', isStatus, { after: before.positions })
    assert.notEqual(instanceOf(caught), instanceOf(before), '宿主重启后实例号应当变了')
    assert.ok(durable(caught).every(f => f.cursor > seen), '已收到的事件被重发了')
    assert.equal(caught.at(-1).data.status, 'idle')

    // 从头读：历史从磁盘上的会话日志来，重启前那一轮还在
    const all = await collectEvents(second, 'resume-1', isStatus)
    assert.ok(JSON.stringify(all).includes('第一句'), '从头读拿不到重启前的事件')

    await second.call('POST', '/v1/sessions/resume-1/messages', { text: '第二句' })
    const next = await collectEvents(second, 'resume-1', isTurnEndAfter('第二句'), { after: caught.positions })
    assert.ok(durable(next).every(f => f.cursor > seen))
    assert.ok(JSON.stringify(next).includes('重启后的回答'))
  } finally {
    await (second ?? first).stop()
  }
})

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`一轮跑到一半宿主没了（${signal}）：不重新打开也读得到这一轮的收尾，之后接着聊不重复`, async () => {
    const id = `lost-${signal.toLowerCase()}`
    const first = await startHost({ sequence: ['slow_success'], chunkDelayMs: 400 })
    let second
    try {
      await first.call('POST', '/v1/sessions', { sessionId: id })
      await first.call('POST', `/v1/sessions/${id}/messages`, { text: '跑到一半的一句' })
      const before = await collectEvents(first, id, f => f.kind === 'session/event' && f.data?.type === 'assistant/attempt'
        || f.kind === 'llm/delta' || f.data?.type === 'request/context')
      await new Promise(resolve => setTimeout(resolve, 600)) // 让前面的事件落盘
      await first.stop({ keepHome: true, signal })

      second = await startHost({ sequence: ['success'], successText: '重启后的回答' }, {}, { home: first.home })
      // 只是看：照官方只读，读完就结束，不启动 Agent
      const seen = await collectEvents(second, id, () => false, { after: before.positions })
      const end = seen.filter(isTurnEnd)
      assert.equal(end.length, 1, JSON.stringify(seen.map(f => f.data?.type ?? f.kind)))
      assert.ok(['interrupted', 'aborted'].includes(end[0].data.data.reason.kind), JSON.stringify(end[0].data))
      assert.deepEqual(seen.at(-1).data, { status: 'idle' }, '没开着的会话最后给一帧空闲')
      const url = `${second.base}/v1/sessions/${id}`
      const headers = { authorization: `Bearer ${second.token}` }
      // 没有更新的了：照「会话不在」回，业务服务的事件泵据此退出，不空转
      const after = `after=${encodeURIComponent(`host:${seen.positions.get('host')}`)}`
      assert.equal((await fetch(`${url}/events?${after}`, { headers })).status, 404)
      assert.equal((await second.call('POST', `/v1/sessions/${id}/messages`, { text: '没打开' })).status, 404, '只读不该把会话打开')

      // 接着聊：恢复时官方写进日志的收尾就是刚才看到的那份（同样的序号），接着读不会再来一遍
      assert.equal((await second.call('POST', '/v1/sessions', { sessionId: id, resume: true, policy: {} })).status, 201)
      await second.call('POST', `/v1/sessions/${id}/messages`, { text: '第二句' })
      const next = await collectEvents(second, id, isTurnEndAfter('第二句'), { after: seen.positions })
      assert.equal(next.filter(isTurnEnd).length, 1, '上一轮的收尾重复了')
      const all = await collectEvents(second, id, isTurnEndAfter('第二句'))
      const stored = new Map(durable(all).map(f => [f.cursor, f.data?.type]))
      for (const frame of durable(seen)) assert.equal(stored.get(frame.cursor), frame.data?.type, '只读看到的和写进日志的对不上')
    } finally {
      await (second ?? first).stop()
    }
  })
}

test('存着的日志坏了：照「会话不在」回，不报 500（业务服务对 500 会一直重试）', async () => {
  const first = await startHost({ sequence: ['success'] })
  let second
  try {
    await first.call('POST', '/v1/sessions', { sessionId: 'broken-log' })
    await first.call('POST', '/v1/sessions/broken-log/messages', { text: '一句' })
    await collectEvents(first, 'broken-log', isTurnEnd)
    await first.stop({ keepHome: true })
    const logs = readdirSync(first.home, { recursive: true }).map(String).filter(name => name.includes('broken-log') && name.endsWith('.jsonl'))
    assert.ok(logs.length > 0, '没找到会话日志')
    for (const name of logs) {
      const lines = readFileSync(join(first.home, name), 'utf8').trimEnd().split('\n')
      writeFileSync(join(first.home, name), [...lines.slice(0, 2), '{"坏了"', ...lines.slice(4)].join('\n') + '\n')
    }
    second = await startHost({ sequence: ['success'] }, {}, { home: first.home })
    const res = await fetch(`${second.base}/v1/sessions/broken-log/events`, { headers: { authorization: `Bearer ${second.token}` } })
    assert.equal(res.status, 404, await res.text())
  } finally {
    await (second ?? first).stop()
  }
})

test('从没有过的会话：事件流照旧 404', async () => {
  const host = await startHost({ sequence: ['success'] })
  try {
    const res = await fetch(`${host.base}/v1/sessions/never-was/events`, { headers: { authorization: `Bearer ${host.token}` } })
    assert.equal(res.status, 404)
  } finally {
    await host.stop()
  }
})

test('位置参数不合规整个拒绝', async () => {
  const host = await startHost({ sequence: ['success'] })
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 'resume-bad' })
    for (const after of ['5', 'e1:5', 'host:x', 'device:3', `host:${'a'.repeat(60)}:1`]) {
      const res = await fetch(`${host.base}/v1/sessions/resume-bad/events?after=${encodeURIComponent(after)}`, {
        headers: { authorization: `Bearer ${host.token}` },
      })
      assert.equal(res.status, 400, `after=${after} 应当被拒绝`)
      await res.body?.cancel()
    }
  } finally {
    await host.stop()
  }
})

test('积压合并：同一来源保持官方序号的先后，来源之间按时间穿插（同一来源里时间倒着也不打乱）', async () => {
  const { mergeByTime } = await import('../plugins/dsh-host/src/state.mjs')
  const root = [{ epoch: 'host', cursor: 5, time: 100 }, { epoch: 'host', cursor: 6, time: 99 }, { epoch: 'host', cursor: 7, time: 300 }]
  const child = [{ epoch: 'host:kid', cursor: 0, time: 150 }, { epoch: 'host:kid', cursor: 1, time: 400 }]
  const merged = mergeByTime([root, child])
  assert.deepEqual(merged.map(f => `${f.epoch}:${f.cursor}`), ['host:5', 'host:6', 'host:kid:0', 'host:7', 'host:kid:1'])
  assert.deepEqual(mergeByTime([[], []]), [])
})

test('子会话在来源里的写法：UUID 这类原样用；不合写法的换成摘要，宿主自己发出的来源自己一定认', async () => {
  const { childKeyOf, childIdOfKey, sourceOf } = await import('../plugins/dsh-host/src/state.mjs')
  const uuid = '0f8c2a52-6a7e-4d1f-9a3b-2c1d4e5f6a7b'
  assert.equal(childKeyOf(uuid), uuid)
  assert.equal(childIdOfKey(uuid), uuid)
  for (const odd of ['团队/成员 1', 'x'.repeat(80)]) {
    const key = childKeyOf(odd)
    assert.match(key, /^~[0-9a-f]{40}$/)
    assert.equal(childKeyOf(odd), key, '同一个编号写法固定')
    assert.equal(childIdOfKey(key), undefined)
    assert.ok(`host:${key}`.length <= 64)
  }
  assert.equal(sourceOf({ id: 'root' }, 'root'), 'host')
  assert.equal(sourceOf({ id: 'root' }, '团队/成员 1'), `host:${childKeyOf('团队/成员 1')}`)
})

test('位置参数认摘要写法的子会话来源', async () => {
  const host = await startHost({ sequence: ['success'] })
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 'resume-hash' })
    const after = encodeURIComponent(`host:~${'a'.repeat(40)}:3`)
    const controller = new AbortController()
    const res = await fetch(`${host.base}/v1/sessions/resume-hash/events?after=${after}`, {
      headers: { authorization: `Bearer ${host.token}` }, signal: controller.signal,
    })
    assert.equal(res.status, 200)
    controller.abort()
  } finally {
    await host.stop()
  }
})
