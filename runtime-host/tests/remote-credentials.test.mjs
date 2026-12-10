/**
 * 宿主的官方凭据服务（remote-credentials.mjs）：记录（个人助理的机器人密钥）存业务服务，引用（网关短期令牌）照官方本地提供方；
 * 读、改、写按版本排他，别人先改了就重读重改；没设业务服务地址时整个照官方本地提供方。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import Provider from '../plugins/dsh-host/src/remote-credentials.mjs'
import { startCredentialsStub } from './support/credentials-stub.mjs'
import { startHost } from './support/harness.mjs'

const TOKEN = 'remote-credentials-host-token-'.padEnd(48, 'x')
const KEY = credentialKey('im-connector', 'bot-1')
const grant = secret => ({ kind: 'grant', payload: { secret } })

async function mount(recordsBaseUrl) {
  const dir = mkdtempSync(join(tmpdir(), 'kw-cred-'))
  const ctx = new Context()
  ctx.plugin(Provider, { path: join(dir, 'credentials.yaml'), dshHome: dir, watch: false, recordsBaseUrl })
  for (let i = 0; i < 50 && ctx.get('credentials') === undefined; i += 1) await new Promise(r => setTimeout(r, 10))
  return { credentials: ctx.get('credentials'), file: join(dir, 'credentials.yaml'), close: () => rmSync(dir, { recursive: true, force: true }) }
}

test('记录存业务服务：写、读、列、删都走它，宿主本地的凭据文件里没有', async () => {
  process.env.KNOWWORK_HOST_TOKEN = TOKEN
  const stub = await startCredentialsStub({ token: TOKEN })
  const env = await mount(`${stub.baseUrl}/`)
  try {
    const updates = []
    env.credentials.ctx.on('credentials/record-updated', key => updates.push(key))
    assert.deepEqual(await env.credentials.modifyRecord(KEY, async current => current ?? grant('s1')), grant('s1'))
    assert.deepEqual(stub.records.get(KEY), { record: grant('s1'), version: 1 })
    assert.deepEqual(await env.credentials.readRecord(KEY), grant('s1'))
    assert.deepEqual(await env.credentials.describeRecord(KEY), { configured: true, kind: 'grant', writable: true })
    assert.deepEqual(await env.credentials.listRecords(), [{ key: KEY, kind: 'grant' }])
    assert.deepEqual(await env.credentials.modifyRecord(KEY, async () => undefined), grant('s1'), '不改时返回原样、不写')
    assert.equal(stub.records.get(KEY).version, 1)
    await env.credentials.deleteRecord(KEY)
    assert.equal(await env.credentials.readRecord(KEY), undefined)
    assert.deepEqual(await env.credentials.describeRecord(KEY), { configured: false, writable: true })
    assert.deepEqual(updates, [KEY, KEY], '写和删之后各通知一次（官方 credentials/record-updated）')
    assert.ok(!existsSync(env.file) || !readFileSync(env.file, 'utf8').includes('im-connector'), '记录不该落在本地文件里')
  } finally {
    env.close()
    await stub.close()
  }
})

test('读、改、写排他：中间有人先改了，重读后把最新的交给 mutate 再写，谁也不盖掉谁', async () => {
  process.env.KNOWWORK_HOST_TOKEN = TOKEN
  let raced = false
  const stub = await startCredentialsStub({
    token: TOKEN,
    beforeWrite: (key, records) => {
      if (raced) return
      raced = true
      records.set(key, { record: grant('别人写的'), version: (records.get(key)?.version ?? 0) + 1 })
    },
  })
  const env = await mount(stub.baseUrl)
  try {
    const seen = []
    const result = await env.credentials.modifyRecord(KEY, async current => {
      seen.push(current?.payload.secret)
      return grant(`${current?.payload.secret ?? '空'}+我的`)
    })
    assert.deepEqual(seen, [undefined, '别人写的'])
    assert.deepEqual(result, grant('别人写的+我的'))
    assert.deepEqual(stub.records.get(KEY), { record: grant('别人写的+我的'), version: 2 })
  } finally {
    env.close()
    await stub.close()
  }
})

test('引用照官方本地提供方：网关令牌这类值不去业务服务', async () => {
  process.env.KNOWWORK_HOST_TOKEN = TOKEN
  const stub = await startCredentialsStub({ token: TOKEN })
  const env = await mount(stub.baseUrl)
  try {
    const ref = credentialRef('KNOWWORK_TEST_GATEWAY_TOKEN')
    await env.credentials.set(ref, 'gw-token')
    assert.equal((await env.credentials.resolve(ref))?.value, 'gw-token')
    assert.match(readFileSync(env.file, 'utf8'), /KNOWWORK_TEST_GATEWAY_TOKEN/)
    assert.deepEqual(stub.requests, [])
  } finally {
    env.close()
    await stub.close()
  }
})

test('没设业务服务地址（试装宿主、测试）：记录照官方存本地文件', async () => {
  const env = await mount('')
  try {
    await env.credentials.modifyRecord(KEY, async () => grant('local'))
    assert.deepEqual(await env.credentials.readRecord(KEY), grant('local'))
    assert.match(readFileSync(env.file, 'utf8'), /im-connector/)
  } finally {
    env.close()
  }
})

test('业务服务不收（令牌不对）：照官方约定把错误抛给调用方', async () => {
  process.env.KNOWWORK_HOST_TOKEN = 'wrong-token'
  const stub = await startCredentialsStub({ token: TOKEN })
  const env = await mount(stub.baseUrl)
  try {
    await assert.rejects(env.credentials.modifyRecord(KEY, async () => grant('x')), /401/)
  } finally {
    env.close()
    await stub.close()
  }
})

test('真实宿主装上它：带着业务服务地址也照常起来，轮换网关令牌（引用）不去业务服务', async () => {
  const stub = await startCredentialsStub({ token: TOKEN })
  const host = await startHost({ sequence: ['success'], successText: '好' },
    { KNOWWORK_HOST_CREDENTIALS_BASE_URL: stub.baseUrl }, { token: TOKEN })
  try {
    const rotated = await host.call('PUT', '/v1/model-credential', { token: 'gw-short-lived-token-0123' })
    assert.ok(rotated.status < 300, JSON.stringify(rotated.body))
    assert.deepEqual(stub.requests, [])
    assert.doesNotMatch(host.stderr(), /failed to import|knowwork-credentials/)
  } finally {
    await host.stop()
    await stub.close()
  }
})
