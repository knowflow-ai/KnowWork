/** 验证生产环境的 PTC 预设，包含真实的 SSH 会话容器和业务工具审批。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { collectEvents, isTurnEnd, isTurnEndAfter, pendingApprovals, startHost } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startSandboxStub } from './support/sandbox-stub.mjs'
import { missingSshPrerequisites, startSshContainer } from './support/ssh-container.mjs'
import { bizTool, startToolsStub } from './support/tools-stub.mjs'

const token = 'ptc-session-'.padEnd(40, 'p')
const skip = missingSshPrerequisites()
const deployPatch = fileURLToPath(new URL('../../deploy/runtime-host/deploy.patch.yml', import.meta.url))

// 工具说明较长时宿主可能因背压结束订阅。只续读日志，不重发请求。
async function completedTurn(host, id, text, all = []) {
  const end = text ? isTurnEndAfter(text) : isTurnEnd
  let after
  for (let i = 0; i < 5; i++) {
    const frames = await collectEvents(host, id, frame => {
      all.push(frame)
      return end(frame, all)
    }, { after, timeoutMs: 30_000 })
    if (frames.length && end(frames.at(-1), all)) return frames.at(-1).data.data.reason.kind
    after = frames.positions
  }
  assert.fail('按游标续订后仍未收到回合结束')
}

for (const action of ['allowed-once', 'rejected', 'cancel']) {
  test(`程序化调用：禁止的工具不可用，写操作等待审批（${action}）`, { skip }, async t => {
    const id = 'ptc-' + action
    const container = await startSshContainer(id)
    const containers = { [id]: container.name }
    const sandbox = await startSandboxStub({ sessionsByToken: { [token]: id }, ssh: { containers }, environment: { containers } })
    const tools = await startToolsStub({ toolsByToken: { [token]: [
      bizTool('kw_blocked'), bizTool('kw_lookup'), bizTool('kw_change', 'write'),
    ] } })
    const code = [
      'try { await tools.kw_blocked({q:"禁止"}) } catch (e) { inspect("blocked") }',
      'inspect(await tools.kw_lookup({q:"查询"}))',
      'inspect(await tools.kw_change({q:"写入"}))',
    ].join('\n')
    const gateway = await startOpenAiStub({ script: [
      { tool: 'run_code', args: { code, description: '查询后写入' } }, { text: '结束' },
    ] })
    let host
    t.after(async () => {
      await host?.stop()
      container.remove()
      await Promise.all([gateway.close(), tools.close(), sandbox.close()])
    })
    host = await startHost({ sequence: ['success'] }, {
      KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
      KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: token,
      KNOWWORK_TOOLS_BASE_URL: tools.baseUrl, KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
    })
    const spec = { sessionId: id, preset: 'kw-ptc', policy: { deny: ['kw_blocked'] }, tools: { token } }
    const url = '/v1/sessions/' + id
    const executed = () => tools.executions().map(r => r.body.toolName)
    assert.equal((await host.call('POST', '/v1/sessions', spec)).status, 201)
    assert.equal((await host.call('POST', url + '/messages', { text: '执行任务' })).status, 202)
    const pending = await pendingApprovals(host, id, 1, 25_000)
    assert.deepEqual(pending.map(a => a.toolName), ['kw_change'])
    assert.deepEqual(executed(), ['kw_lookup'])
    if (action === 'cancel') {
      assert.equal((await host.call('POST', url + '/cancel')).body.settled, true)
      assert.equal(await completedTurn(host, id), 'aborted')
    } else {
      const reply = await host.call('POST', url + '/approvals/' + pending[0].id, { outcome: action })
      assert.equal(reply.status, 200)
      assert.equal(await completedTurn(host, id), 'completed')
    }
    assert.deepEqual((await host.call('GET', url + '/approvals')).body, [])
    assert.deepEqual(executed(), action === 'allowed-once' ? ['kw_lookup', 'kw_change'] : ['kw_lookup'])
    assert.ok(tools.executions().every(r => r.token === token && r.body.agentSessionId === id))
    assert.equal((await host.call('DELETE', url)).status, 200)
    assert.equal((await host.call('POST', '/v1/sessions', { ...spec, resume: true })).status, 201)
    assert.deepEqual((await host.call('GET', url + '/approvals')).body, [])
    assert.deepEqual(executed(), action === 'allowed-once' ? ['kw_lookup', 'kw_change'] : ['kw_lookup'])
  })
}

test('叠加容器部署配置后，PTC 与原生会话的工具清单在恢复前后都互相独立', async t => {
  const gateway = await startOpenAiStub({ pick: () => ({ text: '完成' }) })
  let host
  t.after(async () => {
    await host?.stop()
    await gateway.close()
  })
  host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: token,
    KNOWWORK_HOST_BIND: '127.0.0.1',
  }, { patches: [deployPatch] })
  for (const [id, ptc, resume] of [
    ['plain', false, false], ['program', true, false], ['plain', false, true], ['program', true, true],
  ]) {
    const url = '/v1/sessions/' + id
    const spec = { sessionId: id, resume, policy: {}, ...(ptc ? { preset: 'kw-ptc' } : {}) }
    assert.equal((await host.call('POST', '/v1/sessions', spec)).status, 201)
    const start = gateway.requests.length
    const text = resume ? '恢复后继续' : '首次发言'
    assert.equal((await host.call('POST', url + '/messages', { text })).status, 202)
    await completedTurn(host, id, text)
    const names = gateway.requests[start].body.tools.map(tool => tool.function.name)
    if (ptc) assert.deepEqual(names, ['run_code'])
    else assert.ok(names.includes('bash') && !names.includes('run_code'))
    assert.equal((await host.call('DELETE', url)).status, 200)
  }
})

test('Auto 逐次审查 PTC 内部工具，记住的授权不能覆盖审查，审查失败不执行', { skip }, async t => {
  const id = 'ptc-auto'
  const url = '/v1/sessions/' + id
  const container = await startSshContainer(id)
  const containers = { [id]: container.name }
  const sandbox = await startSandboxStub({ sessionsByToken: { [token]: id }, ssh: { containers }, environment: { containers } })
  const tools = await startToolsStub({
    toolsByToken: { [token]: [bizTool('kw_lookup'), bizTool('kw_change', 'write'), bizTool('kw_ask', 'write')] },
    granted: req => req.body.toolName === 'kw_change',
  })
  const code = ['kw_lookup', 'kw_change', 'kw_change', 'kw_lookup', 'kw_ask']
    .map((name, i) => `try { inspect(await tools.${name}({ q: "${i}" })) } catch { inspect("blocked") }`).join('\n')
  const allow = { text: '{"risk":"low","decision":"allow"}' }
  const gateway = await startOpenAiStub({ script: [
    { tool: 'run_code', args: { code, description: '逐次检查' } },
    allow, allow, { text: '{"risk":"high","decision":"deny","reason":"unsafe"}' },
    { text: 'invalid' }, allow, { text: '结束' },
  ] })
  let host
  t.after(async () => {
    await host?.stop()
    container.remove()
    await Promise.all([gateway.close(), tools.close(), sandbox.close()])
  })
  host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_HOST_AUTO_REVIEW_ENABLED: 'true', KNOWWORK_HOST_BIND: '127.0.0.1',
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: token,
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl, KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
  }, { patches: [deployPatch] })
  const executed = () => tools.executions().map(r => r.body.toolName)
  const spec = { sessionId: id, preset: 'kw-ptc', policy: {}, tools: { token } }
  assert.equal((await host.call('POST', '/v1/sessions', spec)).status, 201)
  assert.equal((await host.call('POST', url + '/messages', { text: '执行任务' })).status, 202)
  for (const name of ['kw_change', 'kw_ask']) {
    const [pending] = await pendingApprovals(host, id, 1, 10_000)
    assert.equal(pending.toolName, name)
    if (name === 'kw_change') assert.match(pending.reason, /拒绝.*unsafe/)
    assert.deepEqual(executed(), ['kw_lookup', 'kw_change'])
    const reply = await host.call('POST', url + '/approvals/' + pending.id, { outcome: 'rejected' })
    assert.equal(reply.status, 200)
  }
  const frames = []
  assert.equal(await completedTurn(host, id, undefined, frames), 'completed')
  const reviews = frames.filter(f => f.kind === 'approval/review').map(f => f.data)
  assert.deepEqual(reviews.map(r => [r.outcome, r.remembered]), [
    ['allow', false], ['allow', true], ['ask', true], ['failed', false], ['ask', false],
  ])
  assert.equal(gateway.requests.length, 7)
  assert.equal((await host.call('DELETE', url)).status, 200)
  assert.equal((await host.call('POST', '/v1/sessions', { ...spec, resume: true })).status, 201)
  assert.deepEqual((await host.call('GET', url + '/approvals')).body, [])
  assert.deepEqual(executed(), ['kw_lookup', 'kw_change'])
})

test('Auto 插件缺失时拒绝打开 PTC 对话，普通对话仍可打开', async t => {
  const patch = fileURLToPath(new URL('./overlays/missing-auto-review.yml', import.meta.url))
  const host = await startHost({ sequence: ['success'] }, { KNOWWORK_HOST_AUTO_REVIEW_ENABLED: 'true' }, { patches: [patch] })
  t.after(() => host.stop())
  const open = spec => host.call('POST', '/v1/sessions', { policy: {}, ...spec })
  const reply = await open({ sessionId: 'requires-review', preset: 'kw-ptc' })
  assert.equal(reply.body.error?.code, 'session_open_failed')
  assert.equal((await open({ sessionId: 'plain' })).status, 201)
})

test('开启 Auto 不审查同宿主的普通对话，关闭后能恢复原 PTC 会话', async t => {
  const gateway = await startOpenAiStub({ script: [{ tool: 'kw_read', args: { q: '读取' } }, { text: '完成' }] })
  const tools = await startToolsStub({ toolsByToken: { [token]: [bizTool('kw_read')] } })
  const env = {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL, KNOWWORK_MODEL_TOKEN: token,
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
  }
  let host
  t.after(async () => {
    await host?.stop()
    await Promise.all([gateway.close(), tools.close()])
  })
  host = await startHost({ sequence: ['success'] }, { ...env, KNOWWORK_HOST_AUTO_REVIEW_ENABLED: 'true' })
  const spec = { sessionId: 'program', preset: 'kw-ptc', policy: {} }
  assert.equal((await host.call('POST', '/v1/sessions', spec)).status, 201)
  const plain = { sessionId: 'plain', policy: {}, tools: { token } }
  assert.equal((await host.call('POST', '/v1/sessions', plain)).status, 201)
  assert.equal((await host.call('POST', '/v1/sessions/plain/messages', { text: '查询' })).status, 202)
  assert.equal(await completedTurn(host, 'plain'), 'completed')
  assert.equal(tools.executions().length, 1)
  assert.equal(gateway.requests.length, 2)
  assert.equal((await host.call('DELETE', '/v1/sessions/program')).status, 200)
  await host.stop({ keepHome: true })
  host = await startHost({ sequence: ['success'] }, { ...env, KNOWWORK_HOST_AUTO_REVIEW_ENABLED: 'false' }, { home: host.home })
  assert.equal((await host.call('POST', '/v1/sessions', { ...spec, resume: true })).status, 201)
})
