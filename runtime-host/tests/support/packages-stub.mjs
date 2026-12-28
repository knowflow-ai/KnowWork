/**
 * 测试用：扮演业务服务的取包接口（server 的 plugins/packages_api.py：GET /internal/extensions/plugin-packages/<摘要>，只认宿主令牌），
 * 和造上传插件压缩包（只写最基本的 ustar 头，顶层目录 package/）。
 */

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'

function header(path, size) {
  const block = Buffer.alloc(512)
  block.write(path, 0, 100, 'utf8')
  block.write('0000644\0', 100, 8, 'ascii')
  block.write('0000000\0', 108, 8, 'ascii')
  block.write('0000000\0', 116, 8, 'ascii')
  block.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  block.write('00000000000\0', 136, 12, 'ascii')
  block.write('        ', 148, 8, 'ascii')
  block.write('0', 156, 1, 'ascii')
  block.write('ustar\0' + '00', 257, 8, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return block
}

/** files：包内相对路径 → 内容；返回 { archive, digest } */
export function tarball(files) {
  const blocks = []
  for (const [path, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    blocks.push(header(`package/${path}`, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  const archive = gzipSync(Buffer.concat(blocks))
  return { archive, digest: createHash('sha256').update(archive).digest('hex') }
}

// 用这段对话的能力（造插件说明 host.md「用这段对话的能力」的写法）：带调它的智能体调业务工具 kw_kb、派子智能体、它调 ledger_submit 交回结果
const AGENT_TOOL = `  const waiting = new Map()
  ctx.tools.register(defineTool({
    name: 'ledger_submit', description: 'submit the check result',
    parameters: { ok: { type: 'boolean', required: true, description: 'ok' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(args, exec) {
      const child = exec.agent?.id
      if (!waiting.has(child)) throw new Error('only for delegated agents')
      waiting.set(child, args)
      return 'received'
    },
  }))
  ctx.tools.register(defineTool({
    name: 'ledger_check', description: 'check with the conversation',
    parameters: { text: { type: 'string', required: true, description: 'text' } },
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('no agent')
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: exec.callId + '-kb', name: 'kw_kb', arguments: { q: args.text } }],
        signal: exec.signal, agent: exec.agent, ...exec.toolStep !== undefined ? { toolStep: exec.toolStep } : {},
      })
      const found = batch.results[0].result
      const childId = crypto.randomUUID()
      waiting.set(childId, undefined)
      let run
      try {
        run = await ctx.subagents.startActivation({
          provider: 'spawn', delivery: 'caller', label: 'check', parent: exec.agent, childId, signal: exec.signal,
          prompt: [{ type: 'text', text: 'CHECK ' + args.text }],
        })
        const result = await run.result
        return { found: found.content.map(block => block.text).join(''), verdict: waiting.get(childId) ?? null, stop: result.stopReason }
      } finally { waiting.delete(childId); await run?.dispose() }
    },
  }))\n`

/**
 * 一个最小的上传插件：登记 ledger_echo（回「版本: 文字」），extraTool 再多登记一个；agentTool 多登记 ledger_check（用这段对话的业务工具和子智能体）
 */
export function ledgerPlugin(version, { extraTool, agentTool = false, name = 'kw-demo-ledger' } = {}) {
  const tool = tool => `  ctx.tools.register(defineTool({
    name: '${tool}', description: 'echo (${version})',
    parameters: { text: { type: 'string', required: true, description: 'text' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return '${version}: ' + args.text },
  }))\n`
  return tarball({
    'package.json': JSON.stringify({
      name, version, type: 'module', main: 'index.mjs',
      peerDependencies: { '@deepseek-ai/dsh-tools': '*' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
    'cordis.patch.yml': `- insert:\n    - id: main\n      name: '${name}'\n`,
    'index.mjs': `import { defineTool } from '@deepseek-ai/dsh-tools'\nexport const name = '${name}'\n`
      + `export const inject = ${JSON.stringify(agentTool ? ['tools', 'subagents'] : ['tools'])}\n`
      + `export function apply(ctx) {\n${tool('ledger_echo')}${extraTool ? tool(extraTool) : ''}`
      + `${agentTool ? AGENT_TOOL : ''}}\n`,
  })
}

/**
 * 带后端的上传插件（清单 knowwork.backend）：页面调 deskRemote.*，智能体的工具 desk_list 调同一个服务。后端不用装饰器语法，
 * 直接调官方的 Remote 标记（造插件的模板也这样写）。broken 让后端起不来
 */
export function deskPlugin(version, { name = 'kw-demo-desk', broken = false } = {}) {
  return tarball({
    'package.json': JSON.stringify({
      name, version, type: 'module',
      exports: { './service': './service.mjs', './tools': './tools.mjs', './package.json': './package.json' },
      peerDependencies: { '@deepseek-ai/dsh-tools': '*', '@deepseek-ai/dsh-typert-protocol': '*' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      knowwork: { backend: { module: `${name}/service`, service: 'desk' }, tools: ['desk_list'] },
    }),
    'cordis.patch.yml': `- insert:\n    - id: '${name}:service'\n      name: '${name}/service'\n    - id: '${name}:tools'\n      name: '${name}/tools'\n`,
    'service.mjs': `import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
export default class Desk extends TypertRemoteService {
  static inject = ['pluginData']
  constructor(ctx) {
    ${broken ? "throw new Error('缺少配置')" : ''}
    super(ctx, 'desk')
    for (const name of ['list', 'add', 'fail', 'odd']) Remote(this[name], { kind: 'method', name, static: false, private: false,
      addInitializer: mark => mark.call(this) })
  }
  async list() { return { version: '${version}', todos: (await this.ctx.pluginData.list('todo:')).map(item => item.value) } }
  async add(id, text) { await this.ctx.pluginData.set('todo:' + id, text); return this.list() }
  async fail() { throw new Error('这条已经处理过了') }
  async odd() { return 10n }
  async secret() { return 'hidden' }
}
`,
    'tools.mjs': `import { defineTool } from '@deepseek-ai/dsh-tools'
export const name = 'desk-tools'
export const inject = ['tools', 'desk']
export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'desk_list', description: 'list todos (${version})', parameters: {},
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute() { return ctx.desk.list() },
  }))
}
`,
  })
}

/** packages：摘要 → 压缩包（也可以故意给一份对不上摘要的）；token 是宿主令牌（启动宿主后再设：getToken） */
export async function startPackagesStub({ packages, getToken }) {
  const requests = []
  const server = createServer((req, res) => {
    const digest = req.url.split('/').pop()
    requests.push({ path: req.url, authorization: req.headers.authorization })
    if (req.headers.authorization !== `Bearer ${getToken()}`) return res.writeHead(401).end('{"detail":"令牌无效"}')
    const archive = packages.get(digest)
    if (archive === undefined) return res.writeHead(404).end('{"detail":"没有这份插件包"}')
    res.writeHead(200, { 'content-type': 'application/gzip' }).end(archive)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/internal/extensions/plugin-packages`,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
