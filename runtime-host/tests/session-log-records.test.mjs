/**
 * 宿主写进官方会话日志的记录（state.mjs 的 RECORD_PREFIX、session-log-repair.mjs）：
 * - 现在写的是官方插件记录（plugin:knowwork/<原类型>，带 ignorable）：宿主重启后从日志恢复会话、接着聊；
 * - 12-04 以前写的旧记录（原类型名、不带 ignorable）：官方恢复时拒绝解读整份日志；宿主启动前修一遍就能恢复。
 * 记录用内容检查拦下员工消息时写的那条（content-safety/blocked），别的几种（技能加载、自动批准、技能门）写法相同。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { startHost, collectEvents, isTurnEnd, isTurnEndAfter } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'
import { startContentSafetyStub } from './support/content-safety-stub.mjs'
import { repairSessionLogs } from '../plugins/dsh-host/src/session-log-repair.mjs'

const WORD = '星河计划'
const TOKEN = 'records-tools-token-'.padEnd(40, 'r')
const SESSION = 'c_records1'

async function startStubs() {
  const gateway = await startOpenAiStub({ script: [{ text: '重启前' }, { text: '重启后的回答' }, { text: '修过以后的回答' }] })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const safety = await startContentSafetyStub({ token: TOKEN, words: [WORD], message: '违反规范' })
  const env = {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway', KNOWWORK_MODEL: 'kw-chat', KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-records-0001-aaaaaaaaa', KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_CONTENT_SAFETY_BASE_URL: safety.baseUrl,
  }
  return { env, close: async () => { await gateway.close(); await tools.close(); await safety.close() } }
}

async function ask(host, text, after = 0) {
  const sent = await host.call('POST', `/v1/sessions/${SESSION}/messages`, { text })
  assert.equal(sent.status, 202, JSON.stringify(sent.body))
  return collectEvents(host, SESSION, isTurnEnd, { after })
}

const turnEnd = frames => frames.filter(f => f.kind === 'session/event').map(f => f.data).findLast(e => e.type === 'turn/end')?.data

/** 恢复以后接着问：事件流从头读，要等这句话之后的那一轮结束（同 e1-restart.test.mjs） */
async function askAfterResume(host, text) {
  const sent = await host.call('POST', `/v1/sessions/${SESSION}/messages`, { text })
  assert.equal(sent.status, 202, JSON.stringify(sent.body))
  return collectEvents(host, SESSION, isTurnEndAfter(text))
}

/** 这段会话的日志文件：<DSH_HOME>/sessions/<目录>/<会话>/session.v4.jsonl[.zstd] */
function logOf(home) {
  const root = join(home, 'sessions')
  for (const project of readdirSync(root)) {
    const dir = join(root, project, SESSION)
    const file = readdirSync(dir, { withFileTypes: true }).find(entry => entry.name.startsWith('session.v4.jsonl'))
    if (file) return join(dir, file.name)
  }
  throw new Error('没找到会话日志')
}
const readLog = path => (path.endsWith('.zstd') ? zstdDecompressSync(readFileSync(path)) : readFileSync(path)).toString('utf8')
const writeLog = (path, text) => writeFileSync(path, path.endsWith('.zstd') ? zstdCompressSync(Buffer.from(text)) : text)

/** 起一个宿主、员工的消息被拦（写一条拦截记录），停掉、留着主目录 */
async function blockedSession(stubs) {
  const host = await startHost({ sequence: ['success'] }, stubs.env)
  const opened = await host.call('POST', '/v1/sessions', { sessionId: SESSION, tools: { token: TOKEN } })
  assert.ok(opened.status < 300, JSON.stringify(opened.body))
  const blocked = await ask(host, `把${WORD}的进度整理一下`)
  assert.equal(turnEnd(blocked)?.reason?.kind, 'blocked')
  const after = await ask(host, '整理一下本周的进度', blocked.positions)
  assert.equal(turnEnd(after)?.reason?.kind, 'completed')
  await host.stop({ keepHome: true })
  return host.home
}

async function resume(home, stubs) {
  const host = await startHost({ sequence: ['success'] }, stubs.env, { home })
  const resumed = await host.call('POST', '/v1/sessions', { sessionId: SESSION, resume: true, policy: {}, tools: { token: TOKEN } })
  return { host, resumed }
}

test('拦截这类记录写成官方插件记录：宿主重启后从日志恢复会话，接着聊', async () => {
  const stubs = await startStubs()
  let host
  try {
    const home = await blockedSession(stubs)
    const log = readLog(logOf(home))
    assert.match(log, /"type":"plugin:knowwork\/content-safety\/blocked"[^\n]*"ignorable":true/, '写的是带 ignorable 的官方插件记录')
    assert.doesNotMatch(log, /"type":"content-safety\/blocked"/)
    let resumed
    ;({ host, resumed } = await resume(home, stubs))
    assert.ok(resumed.status < 300, JSON.stringify(resumed.body))
    assert.equal(turnEnd(await askAfterResume(host, '重启后接着问'))?.reason?.kind, 'completed')
  } finally {
    await host?.stop()
    await stubs.close()
  }
})

test('12-04 以前的旧记录：不修恢复不了（官方拒绝解读整份日志），宿主启动前修一遍就能恢复', async () => {
  const stubs = await startStubs()
  let host
  try {
    const home = await blockedSession(stubs)
    const path = logOf(home)
    // 改回旧写法：原类型名、不带 ignorable（同 12-04 以前宿主直接 session.append 写的）
    writeLog(path, readLog(path).replace('"type":"plugin:knowwork/content-safety/blocked"', '"type":"content-safety/blocked"')
      .replace(/(\{"type":"content-safety\/blocked"[^\n]*),"ignorable":true\}/, '$1}'))
    assert.match(readLog(path), /"type":"content-safety\/blocked"(?![^\n]*ignorable)/)

    const broken = await resume(home, stubs)
    assert.ok(broken.resumed.status >= 400, `旧日志不该恢复得了：${JSON.stringify(broken.resumed.body)}`)
    assert.equal(broken.resumed.body?.error?.code, 'session_open_failed', '官方拒绝解读整份日志（详情在宿主日志里）')
    await broken.host.stop({ keepHome: true })

    const result = repairSessionLogs(join(home, 'sessions'))
    assert.deepEqual({ repaired: result.repaired, events: result.events, failed: result.failed }, { repaired: 1, events: 1, failed: 0 })
    assert.equal(repairSessionLogs(join(home, 'sessions')).skipped, true, '修过（留了标记）的再起宿主直接跳过')

    let resumed
    ;({ host, resumed } = await resume(home, stubs))
    assert.ok(resumed.status < 300, JSON.stringify(resumed.body))
    assert.equal(turnEnd(await askAfterResume(host, '修过以后接着问'))?.reason?.kind, 'completed')
  } finally {
    await host?.stop()
    await stubs.close()
  }
})
