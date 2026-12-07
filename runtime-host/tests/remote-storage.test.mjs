/**
 * 存到业务服务的官方存储后端（remote-storage.mjs）与共享宿主的路由：定时任务表、属主账本存业务服务，宿主换成空数据目录
 * （K8s 上换了机器）重起后照旧；本机的老数据第一次打开时导过去；业务服务晚起时等它。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { RemoteStorageBackend } from '../plugins/dsh-host/src/remote-storage.mjs'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'
import { startStorageStub } from './support/storage-stub.mjs'

const TOKEN = 'remote-storage-host-token-'.padEnd(48, 'x')
const SCHEDULE = { name: 'schedule', version: 2, compatibleVersions: [1], tables: ['tasks'], hasGlobal: false }
const WORKSPACE = { name: 'workspace', version: 2, tables: ['workspaces'], hasGlobal: true }

const backendOn = (stub, importRoot) => new RemoteStorageBackend({ baseUrl: stub.baseUrl, token: TOKEN, importRoot })

test('按条写、删、写全局：落在业务服务，盖上宿主的版本戳；读回来是整份', async () => {
  const stub = await startStorageStub({ token: TOKEN })
  const backend = backendOn(stub)
  try {
    const unit = await backend.kv.open(WORKSPACE)
    assert.deepEqual(await unit.loadAll(), { tables: {}, global: null })
    await unit.putRecord('workspaces', 'w1', { title: '一' })
    await unit.putRecord('workspaces', 'w2', { title: '二' })
    await unit.deleteRecords('workspaces', ['w1', 'nope'])
    await unit.setGlobal({ initialized: true })
    assert.deepEqual(await unit.loadAll(), { tables: { workspaces: { w2: { title: '二' } } }, global: { initialized: true } })
    assert.equal(stub.units.get('workspace').version, 2)
    await assert.rejects(unit.putRecord('nope', 'k', 1), /没有声明表/)
    await unit.close()
    await assert.rejects(unit.putRecord('workspaces', 'k', 1), error => error.code === 'closed')
  } finally {
    await backend.close()
    await stub.close()
  }
})

test('业务服务存的版本这个宿主不认：拒绝打开（version-mismatch），不当成空的', async () => {
  const stub = await startStorageStub({ token: TOKEN })
  stub.units.set('schedule', { version: 9, global: null, tables: { tasks: { t1: {} } } })
  const backend = backendOn(stub)
  try {
    await assert.rejects(backend.kv.open(SCHEDULE), error => error.code === 'version-mismatch')
  } finally {
    await backend.close()
    await stub.close()
  }
})

test('业务服务那边还没有：本机官方 JSON 后端的老数据整份导过去，本机的改名留底；那边已有就不导', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kw-remote-import-'))
  const stub = await startStorageStub({ token: TOKEN })
  try {
    const local = new JsonStorageBackend(root)
    const old = await local.kv.open(SCHEDULE)
    await old.putRecord('tasks', 't1', { record: { id: 't1', title: '日报' } })
    await old.close()
    await local.close()

    const backend = backendOn(stub, root)
    const unit = await backend.kv.open(SCHEDULE)
    assert.deepEqual((await unit.loadAll()).tables, { tasks: { t1: { record: { id: 't1', title: '日报' } } } })
    assert.ok(!readdirSync(root).includes('schedule.json'), '导过的本机文件还在原处，下次会再读')
    assert.ok(readdirSync(root).some(name => name.startsWith('schedule.json.imported-')), '本机的老数据没留底')
    await backend.close()
  } finally {
    await stub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('业务服务比宿主晚起：打开单元一直等它；后端关闭时不再等', async () => {
  const probe = await startStorageStub({ token: TOKEN })
  const port = probe.port
  await probe.close()  // 先占个端口号再关掉：业务服务「还没起来」
  const backend = new RemoteStorageBackend({ baseUrl: `http://127.0.0.1:${port}/internal/host/v1`, token: TOKEN })
  const opening = backend.kv.open(WORKSPACE)
  await new Promise(resolve => setTimeout(resolve, 1500))
  const stub = await startStorageStub({ token: TOKEN, port })
  try {
    const unit = await opening
    assert.deepEqual(await unit.loadAll(), { tables: {}, global: null })
  } finally {
    await backend.close()
    await stub.close()
  }
  const gone = new RemoteStorageBackend({ baseUrl: `http://127.0.0.1:${port}/internal/host/v1`, token: TOKEN })
  const waiting = gone.kv.open(SCHEDULE)
  await gone.close()
  await assert.rejects(waiting, error => error.code === 'closed')
})

// 时间按时区写本地时间（多用户适配层只收这种写法）
const LATER = 'DTSTART;TZID=Asia/Shanghai:20990101T090000\nRRULE:FREQ=DAILY;COUNT=1'
const OWNERS = { a: { workspaceId: 'ws1', userId: 'alice' }, b: { workspaceId: 'ws1', userId: 'bob' } }
const TOOLS = { a: 'rs-token-a-'.padEnd(40, 'a'), b: 'rs-token-b-'.padEnd(40, 'b'), c: 'rs-token-c-'.padEnd(40, 'c') }

/** 按最后一条带标记的用户消息编排：建任务、列任务（宿主会在提问后面再插用户消息，例如定时任务工具的说明，不能只看最后一条） */
function scripted(body) {
  const messages = body.messages ?? []
  const last = messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content))
    .filter(text => text.includes('建任务') || text.includes('列任务')).at(-1) ?? ''
  const answered = messages.at(-1)?.role === 'tool'
  if (answered) return { text: '好' }
  if (last.includes('建任务')) return { tool: 'schedule_create', args: { title: '日报', prompt: '写日报', rrule: LATER, target: 'this_session' } }
  if (last.includes('列任务')) return { tool: 'schedule_list', args: {} }
  return { text: '好' }
}

async function sharedHost(gateway, tools, storage, home) {
  return startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-remote-storage-0001',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_HOST_STORAGE_BASE_URL: storage.baseUrl,
  }, { token: TOKEN, home })
}

async function ask(host, sessionId, who, text) {
  assert.equal((await host.call('POST', '/v1/sessions', { sessionId, owner: OWNERS[who[0]], tools: { token: TOOLS[who] } })).status, 201)
  await host.call('POST', `/v1/sessions/${sessionId}/messages`, { text })
  await collectEvents(host, sessionId, isTurnEnd)
}

const lastToolResult = gateway => JSON.parse(String(gateway.requests.filter(r => r.path.endsWith('/chat/completions')).at(-1)
  .body.messages.filter(m => m.role === 'tool').at(-1).content))

test('共享宿主：定时任务与属主账本存在业务服务；宿主换成空数据目录重起后，本人照样列得到、别人列不到', async () => {
  const gateway = await startOpenAiStub({ pick: scripted })
  const tools = await startToolsStub({ toolsByToken: { [TOOLS.a]: [], [TOOLS.b]: [], [TOOLS.c]: [] } })
  const storage = await startStorageStub({ token: TOKEN })
  let host = await sharedHost(gateway, tools, storage)
  try {
    await ask(host, 'rs-a', 'a', '建任务')
    const taskId = lastToolResult(gateway).id
    assert.ok(taskId, '没建成')
    assert.ok(taskId in (storage.units.get('schedule')?.tables.tasks ?? {}), '任务没存到业务服务')
    const owners = storage.units.get('knowwork_owners')?.tables.owners ?? {}
    assert.deepEqual(owners[`schedule:${taskId}`], OWNERS.a, '属主账本没存到业务服务')
    const local = existsSync(join(host.home, 'storages')) ? readdirSync(join(host.home, 'storages')) : []
    assert.deepEqual(local.filter(name => /schedule|owners/.test(name)), [], '本机还留着一份')

    await host.stop()  // 连同数据目录一起删：换了机器
    host = await sharedHost(gateway, tools, storage)
    await ask(host, 'rs-c', 'a', '列任务')
    const mine = lastToolResult(gateway)
    assert.equal(mine.total, 1, '换了数据目录以后本人的任务没了')
    assert.equal(mine.items[0].id, taskId)
    await ask(host, 'rs-b', 'b', '列任务')
    assert.equal(lastToolResult(gateway).total, 0, '别人的任务列出来了')
  } finally {
    await host.stop()
    await gateway.close()
    await tools.close()
    await storage.close()
  }
})
