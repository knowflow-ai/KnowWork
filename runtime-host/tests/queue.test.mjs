/**
 * 排队（queue.mjs，照官方 dsh-api-session-controller 的 updateQueue）：一轮还在跑时「完成后发送」的消息排在收件箱的下一轮，
 * 按会话列出原话；编辑只换原话、编号不变；插话交给正在跑的这一轮；删除去掉；找不到 404、不能插话 409。
 * 模型由 openai-stub 扮演：第一次调用先回响应头、等测试放行再出字，这期间这一轮一直在跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'

const MODEL_TOKEN = 'gw-token-queue-'.padEnd(40, 'q')

test('排队：列出原话、编辑只换原话、插话交给这一轮、删除；找不到 404，已在下一步的不能再插话 409', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const gateway = await startOpenAiStub({
    pick: () => (++calls === 1 ? { text: '先回答第一句', wait: gate } : { text: `第 ${calls} 次回答` }),
    token: () => MODEL_TOKEN,
  })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: MODEL_TOKEN,
  })
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 'qu-1' })
    await host.call('POST', '/v1/sessions/qu-1/messages', { text: '第一句' })
    const later = text => host.call('POST', '/v1/sessions/qu-1/messages', { text, mode: 'followup' })
    const first = (await later('第二句')).body.messageId
    const second = (await later('第三句')).body.messageId
    const listed = await host.call('GET', '/v1/sessions/qu-1/queue')
    assert.deepEqual(listed.body, [{ id: first, text: '第二句' }, { id: second, text: '第三句' }])

    const edit = (id, text) => host.call('POST', `/v1/sessions/qu-1/queue/${id}`, { kind: 'edit', text })
    assert.deepEqual((await edit(first, '第二句（改）')).body, { accepted: true })
    assert.equal((await edit(first, '   ')).status, 400, '改成空白不收')
    assert.deepEqual((await host.call('GET', '/v1/sessions/qu-1/queue')).body.map(item => item.text),
      ['第二句（改）', '第三句'])

    assert.deepEqual((await host.call('POST', `/v1/sessions/qu-1/queue/${second}`, { kind: 'remove' })).body, { accepted: true })
    assert.deepEqual((await host.call('POST', `/v1/sessions/qu-1/queue/${first}`, { kind: 'steer' })).body, { accepted: true })
    assert.deepEqual((await host.call('GET', '/v1/sessions/qu-1/queue')).body, [], '插话的、删掉的都不在下一轮了')
    const again = await host.call('POST', `/v1/sessions/qu-1/queue/${first}`, { kind: 'steer' })
    assert.equal(again.status, 409, '已经交给这一轮的（在下一步里）不能再插话')
    assert.equal(again.body.error.code, 'steer_unavailable')
    const gone = await host.call('POST', '/v1/sessions/qu-1/queue/nope', { kind: 'remove' })
    assert.deepEqual([gone.status, gone.body.error.code], [404, 'queue_item_not_found'])
    assert.equal((await host.call('POST', `/v1/sessions/qu-1/queue/${first}`, { kind: 'drop' })).status, 400)

    release()
    const frames = await collectEvents(host, 'qu-1', isTurnEnd)
    const said = frames.filter(f => f.kind === 'session/event' && f.data.type === 'user/message')
      .map(f => f.data.data.content.find(block => block.type === 'text')?.text)
    assert.ok(said.includes('第二句（改）'), '插话的以改过的原话进了这一轮')
    assert.ok(!said.includes('第三句'), '删掉的没有发出去')
  } finally {
    await host.stop()
    await gateway.close()
  }
})
