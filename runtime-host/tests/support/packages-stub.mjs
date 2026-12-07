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

// 用这段对话的能力（造插件说明 host.md「用这段对话的能力」的写法）：带调它的智能体调业务工具 kw_kb、派子智能体按 outputSchema 交回
const AGENT_TOOL = `  ctx.tools.register(defineTool({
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
      const run = await ctx.subagents.startActivation({
        provider: 'spawn', delivery: 'caller', label: 'check', parent: exec.agent, signal: exec.signal,
        prompt: [{ type: 'text', text: 'CHECK ' + args.text }],
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      })
      try {
        const result = await run.result
        return { found: found.content.map(block => block.text).join(''), verdict: result.structured ?? null, stop: result.stopReason }
      } finally { await run.dispose() }
    },
  }))\n`

/**
 * 一个最小的上传插件：登记 ledger_echo（回「版本: 文字」），extraTool 再多登记一个；appOnly 的那个写进清单的只给界面的操作；
 * agentTool 多登记 ledger_check（用这段对话的业务工具和子智能体）
 */
export function ledgerPlugin(version, { extraTool, appOnly, agentTool = false, name = 'kw-demo-ledger' } = {}) {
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
      ...appOnly ? { knowwork: { tools: ['ledger_echo', appOnly], appOnlyTools: [appOnly] } } : {},
    }),
    'cordis.patch.yml': `- insert:\n    - id: main\n      name: '${name}'\n`,
    'index.mjs': `import { defineTool } from '@deepseek-ai/dsh-tools'\nexport const name = '${name}'\n`
      + `export const inject = ${JSON.stringify(agentTool ? ['tools', 'subagents'] : ['tools'])}\n`
      + `export function apply(ctx) {\n${tool('ledger_echo')}${extraTool ? tool(extraTool) : ''}${appOnly ? tool(appOnly) : ''}`
      + `${agentTool ? AGENT_TOOL : ''}}\n`,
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
