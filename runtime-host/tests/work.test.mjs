/**
 * 正在进行的工作（work.mjs）：放在后台跑的命令、派出去的子智能体，列得出、看得到输出、能单独停；别的会话碰不到。
 * 命令经沙箱测试桩在本机临时目录里真跑，模型由 openai-stub 扮演。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startSandboxStub } from './support/sandbox-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'

const TOKEN = 'work-tools-token-'.padEnd(40, 'w')
const DELEGATION = 'Your final answer is delivered automatically'
const rootEvent = type => f => f.kind === 'session/event' && f.data.type === type
const childEvent = type => f => f.kind === 'subagent/event' && f.data.event?.type === type

async function start(pick) {
  const gateway = await startOpenAiStub({ pick })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: 'wk-1' } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: 'gw-token-work-'.padEnd(40, 'w'),
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl, KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
  })
  return { host, stop: async () => { await host.stop(); await gateway.close(); await tools.close(); await sandbox.close() } }
}

test('后台命令：工具先返回、任务还在跑；列得出、停得掉；停整轮不影响它', async () => {
  let calls = 0
  const env = await start(() => (++calls === 1
    ? { tool: 'bash', args: { command: 'sleep 60', description: '跑一遍报价', run_in_background: true } }
    : { text: '放在后台跑了' }))
  const { host } = env
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 'wk-1', tools: { token: TOKEN } })
    await host.call('POST', '/v1/sessions', { sessionId: 'wk-2' })
    await host.call('POST', '/v1/sessions/wk-1/messages', { text: '放后台跑' })
    const frames = await collectEvents(host, 'wk-1', isTurnEnd)
    const types = frames.filter(f => f.kind === 'session/event').map(f => f.data.type)
    assert.ok(types.includes('job/registered') && !types.includes('job/settled'), '任务登记了、还没结束')
    assert.ok(types.indexOf('job/registered') < types.indexOf('tool/result'), '登记在工具返回之前')

    await host.call('POST', '/v1/sessions/wk-1/cancel', { keepQueue: true })
    const listed = (await host.call('GET', '/v1/sessions/wk-1/work')).body
    assert.equal(listed.length, 1)
    const { id } = listed[0]
    // 沙箱里的命令，官方的执行协议在它结束时才把输出交回来：在跑时读得到、是空的
    const output = await host.call('GET', `/v1/sessions/wk-1/work/${id}/output`)
    assert.deepEqual([output.status, output.body], [200, { text: '', truncated: false }])

    assert.deepEqual((await host.call('GET', '/v1/sessions/wk-2/work')).body, [])
    assert.equal((await host.call('POST', `/v1/sessions/wk-2/work/${id}/stop`, {})).status, 404, '别的会话停不了')
    assert.equal((await host.call('GET', `/v1/sessions/wk-2/work/${id}/output`)).status, 404, '别的会话看不到')

    assert.deepEqual((await host.call('POST', `/v1/sessions/wk-1/work/${id}/stop`, {})).body, { accepted: true })
    const after = await collectEvents(host, 'wk-1', rootEvent('job/settled'))
    assert.equal(after.find(rootEvent('job/settled')).data.data.status, 'killed')
    assert.deepEqual((await host.call('GET', '/v1/sessions/wk-1/work')).body, [])
  } finally {
    await env.stop()
  }
})

test('子智能体：只停它这一轮，别的会话停不了，停过的按找不到报', async () => {
  let parent = 0
  const never = new Promise(() => {})
  const env = await start(body => {
    if (JSON.stringify(body).includes(DELEGATION)) return { text: '还没看完', wait: never }
    return ++parent === 1 ? { tool: 'subagent', args: { description: '看合同', prompt: '看华东的合同' } } : { text: '知道了' }
  })
  const { host } = env
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 'wk-3' })
    await host.call('POST', '/v1/sessions', { sessionId: 'wk-4' })
    await host.call('POST', '/v1/sessions/wk-3/messages', { text: '分给子智能体' })
    const frames = await collectEvents(host, 'wk-3', childEvent('turn/start'))
    const named = frames.find(rootEvent('subagent/catalog'))
      ?? (await collectEvents(host, 'wk-3', rootEvent('subagent/catalog'))).find(rootEvent('subagent/catalog'))
    const id = named.data.data.childId
    assert.equal(named.data.data.label, '看合同')
    assert.deepEqual((await host.call('GET', '/v1/sessions/wk-3/work')).body, [{ id }])
    const missed = await host.call('POST', `/v1/sessions/wk-4/work/${id}/stop`, {})
    assert.deepEqual([missed.status, missed.body.error.code], [404, 'work_not_found'])

    assert.deepEqual((await host.call('POST', `/v1/sessions/wk-3/work/${id}/stop`, {})).body, { accepted: true })
    const ended = (await collectEvents(host, 'wk-3', childEvent('turn/end'))).find(childEvent('turn/end'))
    assert.equal(ended.data.event.data.reason.kind, 'aborted')
    assert.equal((await host.call('POST', `/v1/sessions/wk-3/work/${id}/stop`, {})).status, 404)
  } finally {
    await env.stop()
  }
})

test('后台命令跑完：输出读得到', async () => {
  let calls = 0
  const env = await start(() => (++calls === 1
    ? { tool: 'bash', args: { command: 'sleep 1; echo 第一行', description: '跑一遍报价', run_in_background: true } }
    : { text: '好' }))
  const { host } = env
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 'wk-1', tools: { token: TOKEN } })
    await host.call('POST', '/v1/sessions/wk-1/messages', { text: '放后台跑' })
    const settled = (await collectEvents(host, 'wk-1', rootEvent('job/settled'))).find(rootEvent('job/settled')).data.data
    assert.equal(settled.status, 'completed')
    const output = await host.call('GET', `/v1/sessions/wk-1/work/${settled.jobId}/output`)
    assert.deepEqual(output.body, { text: '第一行\n', truncated: false })
  } finally {
    await env.stop()
  }
})
