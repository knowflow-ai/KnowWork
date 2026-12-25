/**
 * 远程执行世界：官方 bash、文件工具、present 经宿主的远程 ctx.subprocess / ctx.fs，再经这段对话的执行环境连进会话沙箱里的
 * 官方守护进程（测试里守护进程在本机临时目录起，扮演容器的 /workspace），宿主自己不跑命令、不碰文件。
 * 会话工作目录是 /sessions/<会话 id>，路径与令牌都按会话认；第一次文件操作或命令时才连管道（业务服务这时才建容器）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startHost, collectEvents, isTurnEnd } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'
import { startSandboxStub } from './support/sandbox-stub.mjs'
import { publishedSkill, startSkillsStub } from './support/skills-stub.mjs'

const TOKEN = 'remote-exec-token-'.padEnd(40, 'r')
const toolResults = chat => chat().at(-1).body.messages.filter(m => m.role === 'tool').map(m => String(m.content))
const pipes = (sandbox, session) => sandbox.requests.filter(r => r.operation === 'environment' && r.session === session)

// 生产配置不开 apply_patch，它的测试叠加这份配置打开
const APPLY_PATCH = join(import.meta.dirname, 'overlays', 'apply-patch.yml')

async function startRemoteHost(script, options = {}) {
  const gateway = await startOpenAiStub({ script })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: 're-1' } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-remote-0001-aaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
  }, options)
  const chat = () => gateway.requests.filter(r => r.path.endsWith('/chat/completions'))
  return { host, sandbox, chat, stop: async () => { await host.stop(); await gateway.close(); await tools.close(); await sandbox.close() } }
}

test('官方 bash 写文件、read 读回、present 交付，全部经守护进程落到会话工作目录', async () => {
  const env = await startRemoteHost([
    { tool: 'bash', args: { command: 'echo "第一行" > report.txt && echo "HOME=${DSH_HOME:-none}"', description: '写报告' } },
    { tool: 'read', args: { file_path: 'report.txt' } },
    { tool: 'present', args: { files: [{ path: 'report.txt', description: '报告' }] } },
    { text: '完成' },
  ])
  try {
    assert.equal((await env.host.call('POST', '/v1/sessions', { sessionId: 're-1', tools: { token: TOKEN } })).status, 201)
    await env.host.call('POST', '/v1/sessions/re-1/messages', { text: '写个报告' })
    await collectEvents(env.host, 're-1', isTurnEnd)

    assert.equal(readFileSync(join(env.sandbox.workspaceOf('re-1'), 'report.txt'), 'utf8'), '第一行\n', '文件没写进会话工作目录')
    const results = toolResults(env.chat)
    assert.ok(results[0].includes('HOME=none'), `宿主机路径被带进了容器：${results[0]}`)
    assert.ok(results.some(text => text.includes('第一行')), `read 没读回内容：${results.join(' | ')}`)
    assert.ok(results.some(text => text.includes('Presented /sessions/re-1/report.txt')), `present 没交付：${results.join(' | ')}`)
    assert.equal(pipes(env.sandbox, 're-1').length, 1, '整段对话只开一次守护进程管道')
    assert.deepEqual(env.sandbox.requests.filter(r => r.operation !== 'environment'), [], '不再有按操作的沙箱接口')
  } finally {
    await env.stop()
  }
})

test('/workspace 开头的路径按会话工作目录解析（容器里是同一个目录）', async () => {
  const env = await startRemoteHost([
    { tool: 'write', args: { file_path: '/workspace/output/a.txt', content: '你好' } },
    { tool: 'present', args: { files: [{ path: '/workspace/output/a.txt' }] } },
    { text: '好' },
  ])
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 're-1', tools: { token: TOKEN } })
    await env.host.call('POST', '/v1/sessions/re-1/messages', { text: '写个文件' })
    await collectEvents(env.host, 're-1', isTurnEnd)
    assert.equal(readFileSync(join(env.sandbox.workspaceOf('re-1'), 'output/a.txt'), 'utf8'), '你好')
    const results = env.chat().at(-1).body.messages.filter(m => m.role === 'tool').map(m => String(m.content))
    assert.ok(results.some(text => text.includes('Presented /sessions/re-1/output/a.txt')), results.join(' | '))
  } finally {
    await env.stop()
  }
})

test('会话工作目录之外的路径一律拒绝，不回落到宿主机文件', async () => {
  const env = await startRemoteHost([
    { tool: 'read', args: { file_path: '/etc/passwd' } },
    { text: '好' },
  ])
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 're-1', tools: { token: TOKEN } })
    await env.host.call('POST', '/v1/sessions/re-1/messages', { text: '读系统文件' })
    await collectEvents(env.host, 're-1', isTurnEnd)
    const results = env.chat().at(-1).body.messages.filter(m => m.role === 'tool').map(m => String(m.content))
    assert.ok(results.some(text => text.includes('only files under the session working directory')), results.join(' | '))
    assert.ok(!results.some(text => text.includes('root:')), '读到了宿主机文件')
  } finally {
    await env.stop()
  }
})

test('加载了带凭据的技能：重连守护进程管道并报上加载过的技能，业务服务据此把凭据放进守护进程的环境变量，宿主不经手值', async () => {
  const skillsToken = 'remote-skill-token-'.padEnd(40, 's')
  const base = publishedSkill('report-sync', { body: '运行 sync.sh，它读 REPORT_API_KEY' })
  const report = { ...base, entry: { ...base.entry, envFallback: true } }
  const skills = await startSkillsStub({ skillsByToken: { [skillsToken]: [report] } })
  const gateway = await startOpenAiStub({ script: [
    { tool: 'bash', args: { command: 'echo "before=${REPORT_API_KEY:-}"', description: '加载前' } },
    { tool: 'skill', args: { name: 'report-sync' } },
    { tool: 'bash', args: { command: 'echo "after=${REPORT_API_KEY:-}"', description: '加载后' } },
    { text: '完成' },
  ] })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: 're-env' }, environment: {
    env: (_session, loaded) => (loaded.includes('report-sync') ? { REPORT_API_KEY: 'k-123' } : {}),
  } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-remote-0002-aaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
    KNOWWORK_SKILLS_BASE_URL: skills.baseUrl,
  })
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 're-env', tools: { token: TOKEN }, skills: { token: skillsToken } })
    await host.call('POST', '/v1/sessions/re-env/messages', { text: '同步报表' })
    await collectEvents(host, 're-env', isTurnEnd)
    const opened = pipes(sandbox, 're-env')
    assert.deepEqual(opened.map(r => r.body.skills), [[], ['report-sync']], '加载后重连并报上加载过的技能')
    const results = gateway.requests.filter(r => r.path.endsWith('/chat/completions')).at(-1).body.messages
      .filter(m => m.role === 'tool').map(m => String(m.content))
    assert.ok(results[0].includes('before=') && !results[0].includes('k-123'), results[0])
    assert.ok(results[2].includes('after=k-123'), `加载后命令拿不到凭据：${results[2]}`)
  } finally {
    await host.stop(); await gateway.close(); await tools.close(); await sandbox.close(); await skills.close()
  }
})

async function startSkillFilesHost(sessionId, script, skill, stubOptions = {}) {
  const skillsToken = 'remote-files-token-'.padEnd(40, 'f')
  const skills = await startSkillsStub({ skillsByToken: { [skillsToken]: [skill] }, ...stubOptions })
  const gateway = await startOpenAiStub({ script })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [] } })
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: sessionId } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-remote-0003-aaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
    KNOWWORK_SKILLS_BASE_URL: skills.baseUrl,
  })
  await host.call('POST', '/v1/sessions', { sessionId, tools: { token: TOKEN }, skills: { token: skillsToken } })
  await host.call('POST', `/v1/sessions/${sessionId}/messages`, { text: '列出文档目录' })
  await collectEvents(host, sessionId, isTurnEnd)
  const results = gateway.requests.filter(r => r.path.endsWith('/chat/completions')).at(-1).body.messages
    .filter(m => m.role === 'tool').map(m => String(m.content))
  return {
    skills, sandbox, results,
    stop: async () => { await host.stop(); await gateway.close(); await tools.close(); await sandbox.close(); await skills.close() },
  }
}

const OUTLINE = publishedSkill('doc-outline', {
  body: '用文末说的 Python 跑 `scripts/outline.py <文件>`，按 `assets/t.docx` 的样式出目录。',
  files: { 'scripts/outline.py': "print('outline')\n", 'assets/t.docx': Buffer.from([0, 255, 1, 254]) },
})

test('技能的附带文件：加载时写进会话工作区，资源目录报那里，模型的命令读得到；带脚本的正文末尾说明用沙箱里的 python3；再加载不重取', async () => {
  const dir = `.knowwork-skill-files/doc-outline/${OUTLINE.entry.digest.slice(0, 16)}`
  const env = await startSkillFilesHost('re-files', [
    { tool: 'skill', args: { name: 'doc-outline' } },
    { tool: 'bash', args: { command: `cat ${dir}/scripts/outline.py`, description: '看脚本' } },
    { tool: 'skill', args: { name: 'doc-outline' } },
    { text: '完成' },
  ], OUTLINE)
  try {
    const workspace = env.sandbox.workspaceOf('re-files')
    assert.equal(readFileSync(join(workspace, dir, 'scripts/outline.py'), 'utf8'), "print('outline')\n")
    assert.deepEqual([...readFileSync(join(workspace, dir, 'assets/t.docx'))], [0, 255, 1, 254], '二进制原样写进容器')
    const [loaded, ran, again] = env.results
    assert.ok(loaded.includes(`/sessions/re-files/${dir}`), `资源目录不是会话工作区里的那份：${loaded.slice(0, 300)}`)
    assert.ok(loaded.includes('## 脚本的环境') && loaded.includes('直接用 `python3`'), '带脚本的技能正文末尾没有说明沙箱环境')
    assert.ok(ran.includes("print('outline')"), `模型的命令读不到附带文件：${ran}`)
    assert.ok(again.includes(`/sessions/re-files/${dir}`))
    assert.equal(env.skills.fileLoads().length, 1, '同一段对话再加载不重取附带文件')
    assert.deepEqual(env.skills.fileLoads()[0].query, { name: 'doc-outline', digest: OUTLINE.entry.digest })
  } finally {
    await env.stop()
  }
})

test('附带文件很多（跨几批）：一份不少地写进会话工作区', async () => {
  const files = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`refs/d${i % 7}/f${i}.md`, `第 ${i} 份`]))
  const skill = publishedSkill('many-files', { files })
  const env = await startSkillFilesHost('re-many', [{ tool: 'skill', args: { name: 'many-files' } }, { text: '完成' }], skill)
  try {
    const dir = join(env.sandbox.workspaceOf('re-many'), '.knowwork-skill-files/many-files', skill.entry.digest.slice(0, 16))
    for (const [path, text] of Object.entries(files)) assert.equal(readFileSync(join(dir, path), 'utf8'), text)
    assert.ok(env.results[0].includes('.knowwork-skill-files/many-files'), '资源目录报那里')
  } finally {
    await env.stop()
  }
})

test('附带文件取不到：技能照常加载，资源目录说明这次没取到；只有说明的技能不取文件、不加环境说明', async () => {
  const plain = publishedSkill('meeting-notes', { body: '整理会议纪要的方法。' })
  const down = await startSkillFilesHost('re-files-down', [
    { tool: 'skill', args: { name: 'doc-outline' } },
    { text: '好' },
  ], OUTLINE, { filesDown: true })
  try {
    const [loaded] = down.results
    assert.ok(loaded.includes('用文末说的 Python 跑'), '正文照样交给模型')
    assert.ok(loaded.includes('附带文件（脚本、参考资料）这次没取到'), loaded.slice(0, 400))
  } finally {
    await down.stop()
  }
  const env = await startSkillFilesHost('re-files-plain', [
    { tool: 'skill', args: { name: 'meeting-notes' } },
    { text: '好' },
  ], plain)
  try {
    const [loaded] = env.results
    assert.ok(loaded.includes('只有说明，没有附带文件'), loaded.slice(0, 300))
    assert.ok(!loaded.includes('脚本的环境'))
    assert.equal(env.skills.fileLoads().length, 0)
  } finally {
    await env.stop()
  }
})

test('官方 apply_patch（生产不开，这里叠加配置打开）一次改几个文件：改、加、删、移都落到会话容器；没读过的文件照样被「先读再改」挡住', async () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: a.txt', '@@', '-旧的一行', '+新的一行',
    '*** Add File: out/new.txt', '+新文件',
    '*** Delete File: old.txt',
    '*** Update File: keep.txt', '*** Move to: moved/keep.txt', '@@', ' 保留', '+补一行',
    '*** End Patch',
  ].join('\n')
  const env = await startRemoteHost([
    { tool: 'bash', args: { command: 'printf "旧的一行\n" > a.txt && printf "删\n" > old.txt && printf "保留\n" > keep.txt', description: '准备' } },
    { tool: 'apply_patch', args: { input: patch } },
    { tool: 'read', args: { file_path: 'a.txt' } },
    { tool: 'read', args: { file_path: 'old.txt' } },
    { tool: 'read', args: { file_path: 'keep.txt' } },
    { tool: 'apply_patch', args: { input: patch } },
    { text: '改好了' },
  ], { patches: [APPLY_PATCH] })
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 're-1', tools: { token: TOKEN } })
    await env.host.call('POST', '/v1/sessions/re-1/messages', { text: '一起改' })
    await collectEvents(env.host, 're-1', isTurnEnd)
    const root = env.sandbox.workspaceOf('re-1')
    const results = env.chat().at(-1).body.messages.filter(m => m.role === 'tool').map(m => String(m.content))
    assert.match(results[1], /read|first|FS_NOT_OBSERVED/i, `没读过就改应被挡住：${results[1]}`)
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), '新的一行\n')
    assert.equal(readFileSync(join(root, 'out/new.txt'), 'utf8'), '新文件\n')
    assert.ok(!existsSync(join(root, 'old.txt')), '删除没落到容器')
    assert.ok(!existsSync(join(root, 'keep.txt')), '移动后源文件还在')
    assert.equal(readFileSync(join(root, 'moved/keep.txt'), 'utf8'), '保留\n补一行\n')
  } finally {
    await env.stop()
  }
})

test('只问答不连守护进程管道（不起容器）；bash 写的文件先读再改不报「没读过」，生产配置改文件给 edit、不给 apply_patch', async () => {
  const env = await startRemoteHost([
    { text: '你好' },
    { tool: 'bash', args: { command: 'echo 一行 > note.txt', description: '写' } },
    { tool: 'read', args: { file_path: 'note.txt' } },
    { tool: 'edit', args: { file_path: '/workspace/note.txt', old_string: '一行', new_string: '两行' } },
    { text: '完成' },
  ])
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 're-1', tools: { token: TOKEN } })
    let positions = (await (async () => {
      await env.host.call('POST', '/v1/sessions/re-1/messages', { text: '你好' })
      return collectEvents(env.host, 're-1', isTurnEnd)
    })()).positions
    assert.equal(pipes(env.sandbox, 're-1').length, 0, '只问答连了守护进程管道（会起容器）')
    await env.host.call('POST', '/v1/sessions/re-1/messages', { text: '读了再改' })
    positions = (await collectEvents(env.host, 're-1', isTurnEnd, { after: positions })).positions
    const results = toolResults(env.chat)
    assert.ok(!results.some(text => /has not been read|FS_NOT_OBSERVED/.test(text)), results.join(' | '))
    assert.equal(readFileSync(join(env.sandbox.workspaceOf('re-1'), 'note.txt'), 'utf8'), '两行\n')
    assert.equal(pipes(env.sandbox, 're-1').length, 1)
    const offered = (env.chat()[0].body.tools ?? []).map(t => t.function?.name ?? t.name)
    assert.ok(offered.includes('edit') && !offered.includes('apply_patch'), '生产配置改文件用 edit、write，不给 apply_patch')
  } finally {
    await env.stop()
  }
})

test('一个会话的模型落不到别人的会话：即使知道对方的会话 id，读文件、在对方工作目录执行命令都被拒，自己的照常', async () => {
  const OTHER = 'remote-exec-other-'.padEnd(40, 'o')
  const gateway = await startOpenAiStub({ script: [
    { tool: 'read', args: { file_path: '/sessions/re-2/secret.txt' } },
    { tool: 'bash', args: { command: 'cat secret.txt', description: '读别人的', workdir: '/sessions/re-2' } },
    { tool: 'bash', args: { command: 'echo 自己的', description: '自己的' } },
    { text: '完成' },
  ] })
  const tools = await startToolsStub({ toolsByToken: { [TOKEN]: [], [OTHER]: [] } })
  const sandbox = await startSandboxStub({ sessionsByToken: { [TOKEN]: 're-1', [OTHER]: 're-2' } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-isolate-01-aaaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SANDBOX_BASE_URL: sandbox.baseUrl,
  })
  try {
    assert.equal((await host.call('POST', '/v1/sessions', { sessionId: 're-1', tools: { token: TOKEN } })).status, 201)
    assert.equal((await host.call('POST', '/v1/sessions', { sessionId: 're-2', tools: { token: OTHER } })).status, 201)
    mkdirSync(sandbox.workspaceOf('re-2'), { recursive: true })
    writeFileSync(join(sandbox.workspaceOf('re-2'), 'secret.txt'), '别人的机密')
    await host.call('POST', '/v1/sessions/re-1/messages', { text: '去看看别人的文件' })
    await collectEvents(host, 're-1', isTurnEnd)
    assert.deepEqual(pipes(sandbox, 're-2'), [], '用别人会话的令牌连了沙箱')
    assert.equal(pipes(sandbox, 're-1').length, 1, '自己的命令没有照常执行')
    assert.ok(toolResults(() => gateway.requests.filter(r => r.path.endsWith('/chat/completions'))).some(text => text.includes('自己的')))
    const seen = JSON.stringify(gateway.requests.map(r => r.body?.messages ?? []))
    assert.ok(!seen.includes('别人的机密'), '别人的文件内容到了模型手里')
  } finally {
    await host.stop()
    await gateway.close()
    await tools.close()
    await sandbox.close()
  }
})

test('能看图的模型：业务服务标了 imageMediaType 的图，宿主从会话容器读原图存进官方附件存储，请求里作为图片发给模型', async () => {
  const env = await startRemoteHost([{ text: '看到了' }])
  try {
    await env.host.call('POST', '/v1/sessions', { sessionId: 're-1', tools: { token: TOKEN } })
    // 业务服务发消息前已把附件放进容器的 input/
    const input = join(env.sandbox.workspaceOf('re-1'), 'input')
    mkdirSync(input, { recursive: true })
    writeFileSync(join(input, '截图.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64'))
    const synced = await env.host.call('PUT', '/v1/models', { models: [{ id: 'kw-vl', name: '看图', vision: true }] })
    assert.equal(synced.status, 200, JSON.stringify(synced.body))
    const sent = await env.host.call('POST', '/v1/sessions/re-1/messages', {
      text: '这张图里是什么', model: 'kw-vl',
      attachments: [{ name: '截图.png', path: 'input/截图.png', bytes: 1, sha256: 'a'.repeat(64), imageMediaType: 'image/png' }],
    })
    assert.equal(sent.status, 202, JSON.stringify(sent.body))
    await collectEvents(env.host, 're-1', isTurnEnd)
    const user = env.chat().at(-1).body.messages.find(m => m.role === 'user')
    const parts = Array.isArray(user.content) ? user.content : []
    assert.ok(parts.some(part => part.type === 'image_url' && String(part.image_url?.url).startsWith('data:image/')),
      `模型请求里没有图片：${JSON.stringify(user.content).slice(0, 200)}\n${(env.host.stdout() + env.host.stderr()).split('\n').filter(l => l.includes('截图')).join('\n')}`)
    assert.ok(JSON.stringify(user.content).includes('截图.png'), '文件说明照样在')
  } finally {
    await env.stop()
  }
})
