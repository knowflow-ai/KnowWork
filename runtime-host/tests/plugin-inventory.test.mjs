/**
 * 宿主的插件清单（GET /v1/plugins，业务服务试装上传的插件时读）：照官方插件清单读加载器，激活的标 active；
 * 模块导入不了的没有 fiber（阶段为 null，原因只在宿主日志里，业务服务试装时从日志里找）；另给出此刻登记了的工具名。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHost } from './support/harness.mjs'

const BROKEN = join(dirname(fileURLToPath(import.meta.url)), 'overlays', 'broken-plugin.yml')

test('插件清单：激活的、导入不了的、登记了的工具', async () => {
  const host = await startHost({ sequence: ['success'] }, {}, { patches: [BROKEN] })
  try {
    const listed = await host.call('GET', '/v1/plugins')
    assert.equal(listed.status, 200, JSON.stringify(listed.body))
    const byModule = new Map(listed.body.entries.map(entry => [entry.moduleName, entry]))
    assert.equal(byModule.get('@knowwork/dsh-host/test-tools')?.fiberPhase, 'active')
    const broken = byModule.get('@knowwork/does-not-exist')
    assert.equal(broken?.enabled, true)
    assert.equal(broken?.fiberPhase, null, '导入不了的模块没有 fiber')
    assert.match(host.stdout() + host.stderr(), /does-not-exist/, '原因在宿主日志里')
    assert.ok(listed.body.tools.includes('kw_echo'), '测试工具登记了')
    assert.deepEqual(listed.body.tools, [...listed.body.tools].sort())

    const denied = await fetch(`${host.base}/v1/plugins`, { headers: { authorization: `Bearer ${'x'.repeat(40)}` } })
    assert.equal(denied.status, 401, '要宿主令牌')
  } finally {
    await host.stop()
  }
})
