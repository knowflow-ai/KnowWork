/**
 * 官方子 Agent 在宿主会话里打开，并按父会话继承策略：工具收窄、业务工具、审批、事件。
 *
 * 父子两个 Agent 的模型请求会并发到达，按到达顺序编排不确定，所以用 openai-stub 的 pick
 * 按请求内容区分角色（官方给子 Agent 的首条任务消息后面固定跟一段交付说明「Your final answer is delivered automatically」，
 * 0.2.2-rc.2 起；之前是「Your parent agent id is」），各自按自己的请求次数出回答。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHost, collectEvents, isApprovalAsked, approvalEvent, pendingApprovals } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { bizTool, startToolsStub } from './support/tools-stub.mjs'

const TOKEN = 'tools-token-sub-'.padEnd(40, 's')
const DELEGATION = 'Your final answer is delivered automatically'
const isChildRequest = body => JSON.stringify(body).includes(DELEGATION)
const toolNamesOf = body => (body?.tools ?? []).map(t => t.function?.name)
const subagentEvent = type => f => f.kind === 'subagent/event' && f.data.event?.type === type

/** 父 Agent 第一步委派子 Agent，之后只回答文字；子 Agent 第一步调用 childTool，之后回答文字。 */
function delegationScript(childTool, childArgs) {
  const counts = { parent: 0, child: 0 }
  return body => {
    const role = isChildRequest(body) ? 'child' : 'parent'
    const index = counts[role]++
    if (role === 'parent') {
      return index === 0 ? { tool: 'subagent', args: { description: '子任务', prompt: '请处理子任务' } } : { text: '父会话已收到子任务结果' }
    }
    return index === 0 ? { tool: childTool, args: childArgs } : { text: '子任务完成' }
  }
}

async function startDelegationHost(childTool, childArgs) {
  const gateway = await startOpenAiStub({ pick: delegationScript(childTool, childArgs) })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [bizTool('kw_biz_a')] } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-sub-0001-aaaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
  })
  const chat = () => gateway.requests.filter(r => r.path.endsWith('/chat/completions'))
  return {
    host,
    tools,
    parentRequests: () => chat().filter(r => !isChildRequest(r.body)),
    childRequests: () => chat().filter(r => isChildRequest(r.body)),
    stop: async () => { await host.stop(); await gateway.close(); await tools.close() },
  }
}

test('子 Agent 继承父会话：收窄的工具看不到，业务工具可用且用根会话令牌，事件转发到父会话流', async () => {
  const env = await startDelegationHost('kw_biz_a', { q: '子任务查询' })
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 'sub-1', policy: { deny: ['kw_echo'] }, tools: { token: TOKEN } })
    await env.host.call('POST', '/v1/sessions/sub-1/messages', { text: '把工作交给子 Agent' })
    const frames = await collectEvents(env.host, 'sub-1', subagentEvent('turn/end'), { timeoutMs: 30_000 })

    const parentTools = toolNamesOf(env.parentRequests()[0].body)
    assert.ok(parentTools.includes('subagent'), `父会话没有官方委派工具：${parentTools}`)
    const [childFirst, childSecond] = env.childRequests()
    assert.ok(childFirst, '子 Agent 没有发出模型请求')
    const childTools = toolNamesOf(childFirst.body)
    assert.ok(!childTools.includes('kw_echo'), `父会话收窄的工具子 Agent 仍看得到：${childTools}`)
    assert.ok(childTools.includes('kw_finalize'), `子 Agent 看不到未收窄的工具：${childTools}`)
    assert.ok(childTools.includes('kw_biz_a'), `子 Agent 看不到业务工具：${childTools}`)

    const childId = frames.find(subagentEvent('turn/end')).data.sessionId
    assert.notEqual(childId, 'sub-1')
    const [call] = env.tools.executions()
    assert.ok(call, '子 Agent 的业务工具调用没有到业务服务')
    assert.equal(call.token, TOKEN, '子 Agent 没有使用根会话的令牌')
    assert.equal(call.body.agentSessionId, childId)
    assert.equal(call.idempotencyKey, `${childId}:${call.body.callId}`)
    assert.ok(JSON.stringify(childSecond.body.messages).includes('kw_biz_a 结果'), '业务工具结果没有回到子 Agent 的下一次请求')

    const childEvents = frames.filter(f => f.kind === 'subagent/event' && f.data.sessionId === childId)
    assert.ok(childEvents.some(f => f.data.event.type === 'turn/start'), '父会话流里看不到子会话的回合开始')
    assert.ok(JSON.stringify(childEvents).includes('子任务完成'), '父会话流里看不到子 Agent 的回答')
    assert.ok(frames.some(f => f.kind === 'subagent/status' && f.data.sessionId === childId), '父会话流里看不到子会话状态')
  } finally {
    await env.stop()
  }
})

test('子 Agent 里需要审批的工具：审批出现在父会话的审批列表里，由外部决定后执行', async () => {
  const env = await startDelegationHost('kw_write', { text: '子台账' })
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 'sub-appr' })
    await env.host.call('POST', '/v1/sessions/sub-appr/messages', { text: '让子 Agent 写台账' })
    const asked = await collectEvents(env.host, 'sub-appr', isApprovalAsked, { timeoutMs: 30_000 })
    const frame = asked.at(-1)
    assert.equal(frame.kind, 'subagent/event', '子 Agent 的审批记在它自己的日志里，转发到父会话的流')
    assert.notEqual(frame.data.sessionId, 'sub-appr', '审批应当来自子会话')
    const pending = await pendingApprovals(env.host, 'sub-appr')
    assert.equal(pending.length, 1)
    assert.equal(pending[0].toolName, 'kw_write')
    assert.equal(pending[0].sessionId, frame.data.sessionId)
    assert.equal(pending[0].id, approvalEvent(frame, 'approval/asked').id, '待答项用子会话日志里的官方编号')
    assert.equal((await env.host.call('POST', `/v1/sessions/sub-appr/approvals/${pending[0].id}`, { outcome: 'allowed-once' })).status, 200)
    await collectEvents(env.host, 'sub-appr', subagentEvent('turn/end'), { after: asked.positions, timeoutMs: 30_000 })
    const followup = env.childRequests()[1]
    assert.ok(followup, '审批后子 Agent 没有继续')
    assert.ok(JSON.stringify(followup.body.messages).includes('written: 子台账'), '批准后子 Agent 的工具没有执行')
  } finally {
    await env.stop()
  }
})

test('父会话释放时，子会话的待决审批随之取消，写入不执行', async () => {
  const env = await startDelegationHost('kw_write', { text: '不该写入' })
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 'sub-rej' })
    await env.host.call('POST', '/v1/sessions/sub-rej/messages', { text: '让子 Agent 写台账' })
    await collectEvents(env.host, 'sub-rej', isApprovalAsked, { timeoutMs: 30_000 })
    await pendingApprovals(env.host, 'sub-rej')
    const started = Date.now()
    assert.equal((await env.host.call('DELETE', '/v1/sessions/sub-rej')).status, 200)
    assert.ok(Date.now() - started < 10_000, '释放被子会话的待决审批卡住')
    assert.ok(!env.childRequests().some(r => JSON.stringify(r.body.messages).includes('written: 不该写入')), '未批准的写入被执行了')
  } finally {
    await env.stop()
  }
})

test('子 Agent 做完后按名字 send_message 能接着用：宿主挂了官方会话查询服务（照 dsh-base，不开全文搜索）', async () => {
  // 主智能体：派出 worker → 等它做完的通知 → 按名字发话 → 收尾；子智能体：先答一次，收到消息后再答一次
  const counts = { parent: 0, child: 0 }
  const parent = [
    { tool: 'subagent', args: { description: '读材料', name: 'worker', prompt: '读一下材料' } },
    { text: '等它做完' },
    { tool: 'send_message', args: { agent: 'worker', message: '用户补充了回答，接着做' } },
    { text: '已转告' },
    { text: '完成' },
  ]
  const child = [{ text: '材料读完了' }, { text: '收到补充，做完了' }]
  const gateway = await startOpenAiStub({
    pick: body => (isChildRequest(body)
      ? child[Math.min(counts.child++, child.length - 1)]
      : parent[Math.min(counts.parent++, parent.length - 1)]),
  })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-sub-0003-cccccccc',
  })
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 'sub-msg' })
    await host.call('POST', '/v1/sessions/sub-msg/messages', { text: '派个子 Agent' })
    // 子 Agent 第二次回合结束：说明 send_message 把它叫醒了
    const turnEnds = (frames) => frames.filter(subagentEvent('turn/end')).length
    await collectEvents(host, 'sub-msg', (_frame, all) => turnEnds(all) >= 2, { timeoutMs: 60_000 })
    const parentBodies = gateway.requests.filter(r => r.path.endsWith('/chat/completions') && !isChildRequest(r.body))
    const sendResult = JSON.stringify(parentBodies.map(r => r.body.messages))
    assert.ok(!sendResult.includes('requires the sessionQuery service'), 'send_message 报了缺会话查询服务')
    assert.equal(counts.child, 2, '子 Agent 没有因为 send_message 再起一轮')
  } finally {
    await host.stop()
    await gateway.close()
  }
})
