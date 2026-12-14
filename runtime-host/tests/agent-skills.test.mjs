/**
 * 按子会话收窄技能（state.mjs 的 setAgentSkills、agent-skills.mjs）：真实 DSH 组合 + 官方技能注册表与 `skill` 工具，
 * 测试插件给子智能体只开 meeting-notes。看三件事：子智能体的技能目录只有它；硬加载别的技能拿不到正文；根会话不受影响。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHost, collectEvents } from './support/harness.mjs'
import { startOpenAiStub } from './support/openai-stub.mjs'
import { publishedSkill, startSkillsStub } from './support/skills-stub.mjs'
import { startToolsStub } from './support/tools-stub.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILLS_TOKEN = 'skills-token-agent-'.padEnd(40, 'a')
const TOOLS_TOKEN = 'tools-token-agent-'.padEnd(40, 't')
const DELEGATION = 'Your final answer is delivered automatically'
const isChild = body => JSON.stringify(body).includes(DELEGATION)
const textOf = body => JSON.stringify(body?.messages ?? [])

function overlay() {
  const file = join(mkdtempSync(join(tmpdir(), 'kw-agent-skills-')), 'overlay.yml')
  writeFileSync(file, ['- insert:', '    - id: kw-test-agent-skills', `      name: '${join(HERE, 'support', 'agent-skills-probe.mjs')}'`,
    '      config:', '        allow: [meeting-notes]', ''].join('\n'))
  return file
}

test('子智能体只看得到、只加载得了扩展给它开的技能；根会话照旧看到全部', async () => {
  const counts = { root: 0, child: 0 }
  const gateway = await startOpenAiStub({
    pick: body => {
      if (isChild(body)) {
        return counts.child++ === 0 ? { tool: 'skill', args: { name: 'contract-extract' } } : { text: '子任务做完了' }
      }
      return counts.root++ === 0 ? { tool: 'subagent', args: { description: '整理纪要', prompt: '整理一下会议纪要' } } : { text: '收到' }
    },
  })
  const skillsStub = await startSkillsStub({ skillsByToken: { [SKILLS_TOKEN]: [
    publishedSkill('contract-extract', { body: '按字段抽取合同的方法。' }),
    publishedSkill('meeting-notes', { body: '整理会议纪要的方法。' }),
  ] } })
  const tools = await startToolsStub({ toolsByToken: { [TOOLS_TOKEN]: [] } })
  const host = await startHost({ sequence: ['success'] }, {
    KNOWWORK_MODEL_PROVIDER: 'knowwork-gateway',
    KNOWWORK_MODEL: 'kw-chat',
    KNOWWORK_MODEL_BASE_URL: gateway.baseURL,
    KNOWWORK_MODEL_TOKEN: 'gw-token-agent-skills-aaaaaaa',
    KNOWWORK_TOOLS_BASE_URL: tools.baseUrl,
    KNOWWORK_SKILLS_BASE_URL: skillsStub.baseUrl,
  }, { patches: [overlay()] })
  try {
    await host.call('POST', '/v1/sessions', { sessionId: 'as-1', tools: { token: TOOLS_TOKEN }, skills: { token: SKILLS_TOKEN } })
    await host.call('POST', '/v1/sessions/as-1/messages', { text: '派个子智能体整理纪要' })
    await collectEvents(host, 'as-1', f => f.kind === 'subagent/event' && f.data.event?.type === 'turn/end', { timeoutMs: 60_000 })
    const chat = gateway.requests.filter(r => r.path.endsWith('/chat/completions'))
    const root = chat.find(r => !isChild(r.body))
    const [first, second] = chat.filter(r => isChild(r.body))
    assert.match(textOf(root.body), /contract-extract/, '根会话该看到全部技能')
    assert.match(textOf(root.body), /meeting-notes/)
    assert.match(textOf(first.body), /meeting-notes/, '子智能体该看到给它开的技能')
    assert.ok(!textOf(first.body).includes('contract-extract'), '子智能体看到了没给它开的技能')
    const loaded = skillsStub.contentLoads().map(r => r.path)
    assert.ok(!loaded.some(path => path.includes('contract-extract')), `没给它开的技能被拉了正文：${loaded}`)
    const refused = JSON.stringify(second.body.messages.filter(m => m.role === 'tool').at(-1))
    assert.ok(!refused.includes('按字段抽取合同的方法'), '没给它开的技能正文交给了模型')
  } finally {
    await host.stop()
    await gateway.close()
    await skillsStub.close()
    await tools.close()
  }
})
