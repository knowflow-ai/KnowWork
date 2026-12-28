/**
 * 云端对话的文件页：宿主挂官方工作区文件（dsh-api-workspace-files），按会话列目录、全工作区搜索。
 * 读的是 ctx.fs（会话容器，测试里由沙箱替身在本机起官方守护进程、临时目录扮演容器的 /workspace），
 * 搜索的 ripgrep 经 ctx.subprocess 在同一个执行环境里跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { collectEvents, isTurnEnd, startHost } from './support/harness.mjs'
import { startToolsStub } from './support/tools-stub.mjs'
import { startSandboxStub } from './support/sandbox-stub.mjs'

const TOKEN = 'workspace-files-token-'.padEnd(40, 'w')
// 替身的守护进程就在本机：宿主上随包带的 ripgrep 直接能用（生产里换成容器里装的 rg）
const HOST_RG = createRequire(import.meta.url)('@vscode/ripgrep').rgPath

async function startFilesHost() {
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: 'wf-1' } })
  const start = home => startHost({ sequence: ['success'] }, {
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
    KNOWWORK_SANDBOX_RIPGREP: HOST_RG,
  }, home === undefined ? {} : { home })
  const env = {
    host: await start(),
    sandbox,
    /** 宿主重启：数据留着，会话都没打开 */
    async restart() {
      await env.host.stop({ keepHome: true })
      env.host = await start(env.host.home)
    },
    stop: async () => { await env.host.stop(); await tools.close(); await sandbox.close() },
  }
  return env
}

function seed(workspace) {
  mkdirSync(join(workspace, 'output', 'charts'), { recursive: true })
  writeFileSync(join(workspace, 'report.md'), '# 季度报告\n')
  writeFileSync(join(workspace, 'output', 'summary.docx'), 'x')
  writeFileSync(join(workspace, 'output', 'charts', 'revenue.png'), 'x')
}

test('按会话列目录：根、子目录，条目带类型；路径落不到会话工作目录外', async () => {
  const env = await startFilesHost()
  try {
    assert.equal((await env.host.call('POST', '/v1/sessions', { sessionId: 'wf-1', tools: { token: TOKEN } })).status, 201)
    seed(env.sandbox.workspaceOf('wf-1'))
    const root = await env.host.call('GET', '/v1/sessions/wf-1/files?path=')
    assert.equal(root.status, 200, JSON.stringify(root.body))
    const names = Object.fromEntries(root.body.entries.map(entry => [entry.name, entry.type]))
    assert.deepEqual(names, { output: 'directory', 'report.md': 'file' })
    const nested = await env.host.call('GET', '/v1/sessions/wf-1/files?path=output')
    assert.deepEqual(nested.body.entries.map(entry => entry.name).sort(), ['charts', 'summary.docx'])
    const outside = await env.host.call('GET', `/v1/sessions/wf-1/files?path=${encodeURIComponent('../../etc')}`)
    assert.equal(outside.status, 400, JSON.stringify(outside.body))
    assert.equal(outside.body.error.code, 'workspace-file/outside-workspace')
    // 对着文件列目录：带回官方的错误码，业务服务按码说「这不是一个文件夹」
    const notFolder = await env.host.call('GET', '/v1/sessions/wf-1/files?path=report.md')
    assert.equal(notFolder.status, 400)
    assert.equal(notFolder.body.error.code, 'workspace-file/not-directory')
  } finally {
    await env.stop()
  }
})

test('会话没打开时（宿主重启过、空闲释放了）：列目录、看版本、搜索都报会话不在，恢复打开以后照常', async () => {
  const env = await startFilesHost()
  try {
    const open = { sessionId: 'wf-1', tools: { token: TOKEN } }
    assert.equal((await env.host.call('POST', '/v1/sessions', open)).status, 201)
    await env.host.call('POST', '/v1/sessions/wf-1/messages', { text: '你好' })
    await collectEvents(env.host, 'wf-1', isTurnEnd)
    await env.restart()
    seed(env.sandbox.workspaceOf('wf-1'))
    for (const answer of [
      await env.host.call('GET', '/v1/sessions/wf-1/files?path=output'),
      await env.host.call('GET', '/v1/sessions/wf-1/files/stat?path=report.md'),
      await env.host.call('POST', '/v1/sessions/wf-1/files/search', { query: 'report' }),
    ]) {
      assert.equal(answer.status, 404, JSON.stringify(answer.body))
      assert.equal(answer.body.error.code, 'session_not_found')
    }
    const resumed = await env.host.call('POST', '/v1/sessions', { ...open, resume: true, policy: {} })
    assert.equal(resumed.status, 201, JSON.stringify(resumed.body))
    const listed = await env.host.call('GET', '/v1/sessions/wf-1/files?path=output')
    assert.deepEqual(listed.body.entries.map(entry => entry.name).sort(), ['charts', 'summary.docx'])
  } finally {
    await env.stop()
  }
})

test('文件的版本号（官方 stat）：只拿版本与大小、不读内容；改了版本就变；找不到 404，文件夹、工作目录外照官方的码', async () => {
  const env = await startFilesHost()
  try {
    assert.equal((await env.host.call('POST', '/v1/sessions', { sessionId: 'wf-1', tools: { token: TOKEN } })).status, 201)
    const workspace = env.sandbox.workspaceOf('wf-1')
    seed(workspace)
    const first = await env.host.call('GET', '/v1/sessions/wf-1/files/stat?path=report.md')
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(typeof first.body.version, 'string')
    assert.equal(first.body.size, Buffer.byteLength('# 季度报告\n'))
    writeFileSync(join(workspace, 'report.md'), '# 季度报告（改过）\n\n多了一段\n')
    const second = await env.host.call('GET', '/v1/sessions/wf-1/files/stat?path=report.md')
    assert.notEqual(second.body.version, first.body.version, '改了文件，版本号跟着变')
    const missing = await env.host.call('GET', '/v1/sessions/wf-1/files/stat?path=nope.md')
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'workspace-file/not-found')
    const folder = await env.host.call('GET', '/v1/sessions/wf-1/files/stat?path=output')
    assert.equal(folder.status, 400)
    assert.equal(folder.body.error.code, 'workspace-file/not-regular-file')
    const outside = await env.host.call('GET', `/v1/sessions/wf-1/files/stat?path=${encodeURIComponent('../../etc/hosts')}`)
    assert.equal(outside.status, 400)
    assert.equal(outside.body.error.code, 'workspace-file/outside-workspace')
    assert.equal((await env.host.call('GET', '/v1/sessions/wf-1/files/stat?path=')).status, 400)
  } finally {
    await env.stop()
  }
})

test('全工作区搜索：按文件名与路径找，结果是相对工作目录的路径', async () => {
  const env = await startFilesHost()
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 'wf-1', tools: { token: TOKEN } })
    seed(env.sandbox.workspaceOf('wf-1'))
    const found = await env.host.call('POST', '/v1/sessions/wf-1/files/search', {
      query: 'revenue', excludedPaths: [], includeHidden: false, respectGitignore: true,
    })
    assert.equal(found.status, 200, JSON.stringify(found.body))
    assert.ok(found.body.matches.some(match => match.path === 'output/charts/revenue.png'), JSON.stringify(found.body))
    const bad = await env.host.call('POST', '/v1/sessions/wf-1/files/search', { query: 42 })
    assert.equal(bad.status, 400)
  } finally {
    await env.stop()
  }
})
