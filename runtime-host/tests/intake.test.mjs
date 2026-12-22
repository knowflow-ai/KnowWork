// 收合同（intake.mjs）：两种宿主共用的那段。真起宿主的整轮在 smoke、answer-mode、turn-context 等测试里，这里只钉住
// 合同怎么变成会话状态与这一轮的消息（Agent 用替身）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HostError, createTurnIntake, provision, sessionContractOf } from '../plugins/dsh-host/src/intake.mjs'
import { createTurnImages } from '../plugins/dsh-host/src/turn-images.mjs'
import { MENTION_PREFIX } from '../plugins/dsh-host/src/mentions.mjs'
import { dropSession, getSession, pluginSettingsOf } from '../plugins/dsh-host/src/state.mjs'

const TOKEN = 't'.repeat(40)

function fakeAgent(current = { provider: 'gw', model: 'default' }) {
  const sent = []
  return {
    sent,
    model: { current: () => current, select: (choice) => sent.push(['select', choice]) },
    followup: (message) => sent.push(['followup', message]),
    steer: (message) => sent.push(['steer', message]),
  }
}

const intake = (known = ['default', 'fast']) =>
  createTurnIntake({ models: { knows: (id) => known.includes(id) }, provider: 'gw', fallbackTimeZone: 'Asia/Shanghai' })

test('开会话的合同建成会话状态：策略、令牌、属主都在；恢复会话必须带策略；格式不对拒收', () => {
  const contract = sessionContractOf({
    sessionId: 'c_intake1', resume: true, policy: { deny: ['bash'], gate: { requiredTool: 'show_result', maxNudges: 2 } },
    tools: { token: TOKEN }, owner: { workspaceId: 'ws', userId: 'u1' },
  })
  const state = provision(contract)
  try {
    assert.equal(getSession('c_intake1'), state)
    assert.deepEqual(state.policy, { deny: ['bash'], gate: { requiredTool: 'show_result', maxNudges: 2 } })
    assert.deepEqual([state.toolAccess, state.skillAccess, state.owner], [{ token: TOKEN }, undefined, { workspaceId: 'ws', userId: 'u1' }])
  } finally {
    dropSession(state)
  }
  assert.throws(() => sessionContractOf({ sessionId: 'c_1', resume: true }), (e) => e instanceof HostError && e.code === 'policy_required')
  for (const bad of [{ sessionId: 'a b' }, { sessionId: 'c_1', tools: { token: 'short' } }, { sessionId: 'c_1', owner: { userId: 'u' } },
    { sessionId: 'c_1', policy: { deny: 'bash' } }, { sessionId: 'c_1', policy: { denyCommands: 'goal' } }, { sessionId: 'c_1', policy: { gate: { maxNudges: 9 } } }]) {
    assert.throws(() => sessionContractOf(bad), (e) => e instanceof HostError && e.status === 400, JSON.stringify(bad))
  }
})

test('预置插件的会话设置（pluginSettings）进会话状态，插件按自己的键读；不带就是空的；格式不对、太大拒收', () => {
  const state = provision(sessionContractOf({ sessionId: 'c_intake_settings', pluginSettings: { 'web-search': { fetch: 'remote' } } }))
  try {
    assert.deepEqual(pluginSettingsOf('c_intake_settings', 'web-search'), { fetch: 'remote' })
    assert.equal(pluginSettingsOf('c_intake_settings', 'goal'), undefined)
    assert.equal(pluginSettingsOf('c_nobody', 'web-search'), undefined)
    assert.ok(Object.isFrozen(state.pluginSettings['web-search']), '插件拿到的是冻结的副本，改不了别的插件看到的')
  } finally {
    dropSession(state)
  }
  assert.deepEqual(sessionContractOf({ sessionId: 'c_1' }).pluginSettings, {})
  for (const pluginSettings of [[], { 'Bad Key': {} }, { goal: 'x' }, { goal: [] }, { goal: { x: 'a'.repeat(5000) } }]) {
    assert.throws(() => sessionContractOf({ sessionId: 'c_1', pluginSettings }), (e) => e instanceof HostError && e.status === 400,
      JSON.stringify(pluginSettings).slice(0, 60))
  }
})

test('这一轮的合同写成用户消息：原话后面跟 @ 的说明块，时区在消息来源上；语言、目录、回答方式记进会话状态', async () => {
  const state = provision(sessionContractOf({ sessionId: 'c_intake2' }))
  try {
    const agent = fakeAgent()
    const result = await intake()(agent, state, {
      text: '报销标准', language: 'zh', timeZone: 'Asia/Tokyo', answerMode: 'quick',
      knowledge: { bases: [{ id: 'builtin.kb1', name: '制度库', description: '' }], omitted: 0 },
      mentions: [{ type: 'knowledge_base', id: 'builtin.kb1', name: '制度库' }],
    })
    const [[how, message]] = agent.sent
    assert.equal(how, 'followup')
    assert.equal(result.messageId, message.id)
    assert.equal(message.content[0].text, '报销标准')
    assert.ok(message.content[1].text.startsWith(MENTION_PREFIX), '@ 的说明块紧跟原话（业务服务投影据此显示小标签）')
    assert.equal(message.source.clientTimeZone, 'Asia/Tokyo')
    assert.deepEqual([state.language, state.knowledgeCatalog.bases[0].id], ['zh', 'builtin.kb1'])
    assert.deepEqual(state.answerModes.get(String(message.id)), { mode: 'quick', spec: undefined })
  } finally {
    dropSession(state)
  }
})

test('插话进正在跑的那一轮；选了别的模型按官方会话级选择换，宿主不认识的拒收（409 model_unknown）', async () => {
  const agent = fakeAgent()
  const receive = intake()
  await receive(agent, undefined, { text: '只看今年', mode: 'steer', model: 'fast' })
  assert.deepEqual(agent.sent.map(([how]) => how), ['select', 'steer'])
  assert.deepEqual(agent.sent[0][1], { provider: 'gw', model: 'fast' })
  await assert.rejects(receive(agent, undefined, { text: 'x', model: 'nope' }), (e) => e.status === 409 && e.code === 'model_unknown')
  await assert.rejects(receive(agent, undefined, { text: 'x', mode: 'later' }), (e) => e.status === 400)
  await assert.rejects(receive(agent, undefined, { text: '' }), (e) => e.code === 'invalid_request')
  await assert.rejects(receive(agent, undefined, { text: 'x', answerMode: 'custom' }), (e) => e.code === 'invalid_request',
    '扩展的回答方式要带放行清单与指令')
})

test('模型能看图时业务服务标了 imageMediaType 的图：从会话容器读原图存进官方附件存储，作为官方图片块跟在这个文件的说明后面；读不出的这一张只给说明', async () => {
  const state = provision(sessionContractOf({ sessionId: 'c_intake_img' }))
  const reads = []
  const saved = []
  const fs = {
    resolve: async (path) => ({ targetKey: path, displayPath: path }),
    readBytes: async (target, _signal, cap) => {
      reads.push([target.targetKey, cap])
      if (target.targetKey.endsWith('坏.png')) throw new Error('not found')
      return new Uint8Array([1, 2, 3])
    },
  }
  const attachments = {
    imageLimits: { maxImageBytes: 50, maxMessageImageBytes: 40, mediaTypes: ['image/png', 'image/jpeg'] },
    saveImage: async (input) => {
      saved.push(input)
      return { attachmentId: `img_${saved.length}`, mediaType: input.mediaType, bytes: 3, width: 1, height: 1 }
    },
  }
  const ctx = { get: (name) => ({ attachments, fs })[name] }
  const receive = createTurnIntake({
    models: { knows: () => true }, provider: 'gw', fallbackTimeZone: 'Asia/Shanghai',
    showImages: createTurnImages(ctx, { warn() {} }),
  })
  const file = (name, extra = {}) => ({ name, path: `input/${name}`, bytes: 3, sha256: 'a'.repeat(64), ...extra })
  try {
    const agent = fakeAgent()
    await receive(agent, state, {
      text: '看看这几张',
      attachments: [file('图.png', { imageMediaType: 'image/png' }), file('说明.txt'), file('坏.png', { imageMediaType: 'image/png' })],
    })
    const [[, message]] = agent.sent
    assert.deepEqual(message.content.map((block) => block.type), ['text', 'text', 'image', 'text', 'text'])
    assert.equal(message.content[2].attachment.attachmentId, 'img_1')
    assert.ok(message.content[1].text.includes('图.png'), '图片块紧跟它的文件说明')
    assert.deepEqual(reads, [['/sessions/c_intake_img/input/图.png', 40], ['/sessions/c_intake_img/input/坏.png', 40]],
      '从这段对话的会话容器读，上限取单图与单条消息上限里小的')
    assert.deepEqual(saved.map((input) => [input.mediaType, input.name]), [['image/png', '图.png']])
    await assert.rejects(receive(agent, state, { text: 'x', attachments: [file('a.gif', { imageMediaType: 'image/gif' })] }),
      (e) => e.status === 400)
    const plain = fakeAgent()
    await intake()(plain, state, { text: '没接看图', attachments: [file('图.png', { imageMediaType: 'image/png' })] })
    assert.deepEqual(plain.sent[0][1].content.map((block) => block.type), ['text', 'text'], '没给 showImages（本机宿主）时只有说明')
  } finally {
    dropSession(state)
  }
})

test('存图有每轮的时间预算：用完以后还没轮到的图只给说明，不拖住「发消息」的回应', async () => {
  let clock = 0
  const saved = []
  const ctx = {
    get: (name) => ({
      fs: {
        resolve: async (path) => ({ targetKey: path, displayPath: path }),
        readBytes: async () => { clock += 10; return new Uint8Array([1]) },
      },
      attachments: {
        imageLimits: { maxImageBytes: 9, maxMessageImageBytes: 9, mediaTypes: ['image/png'] },
        saveImage: async (input) => { saved.push(input.name); return { attachmentId: input.name } },
      },
    })[name],
  }
  const imagesOf = createTurnImages(ctx, { warn() {} }, { budgetMs: 15, now: () => clock })
  const file = (name) => ({ name, image: { mediaType: 'image/png', at: `input/${name}` } })
  const shown = await imagesOf('s1', [file('a.png'), file('b.png'), file('c.png')])
  assert.deepEqual(saved, ['a.png', 'b.png'], '第三张开始时预算已用完')
  assert.equal(shown.size, 2)
})
