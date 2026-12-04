/**
 * 技能附带文件落到执行环境（skill-files.mjs）与附带文件的校验（skill-catalog.mjs 的 filesOf）的离线单测。
 * 端到端（真宿主、模型看到的资源目录、沙箱里有文件）在 remote-exec.test.mjs。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SkillCatalogError, filesOf } from '../plugins/dsh-host/src/skill-catalog.mjs'
import { SESSION_DIR, filesConfigOf, placeSkillFiles } from '../plugins/dsh-host/src/skill-files.mjs'

const digestOf = text => createHash('sha256').update(text).digest('hex')
const skillAt = (name, seed) => ({ name, digest: digestOf(`${name}:${seed}`) })
const SCRIPT = Buffer.from("print('hi')\n")
const TEMPLATE = Buffer.from([0, 255, 1, 254, 2])
const FILES = Object.freeze([
  { path: 'scripts/outline.py', content: SCRIPT },
  { path: 'assets/t.docx', content: TEMPLATE },
])

function counting(files = FILES) {
  let calls = 0
  return { fetchFiles: async () => { calls += 1; return files }, calls: () => calls }
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kw-skill-files-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 只认绝对路径的内存文件服务，形状同 remote-fs（resolve、readText、writeText、writeBytes） */
function memoryFs({ bytes = true } = {}) {
  const files = new Map()
  const writes = []
  const fs = {
    files, writes,
    resolve: async path => ({ targetKey: path, displayPath: path }),
    readText: async (target) => {
      if (!files.has(target.targetKey)) throw new Error('not found')
      return files.get(target.targetKey).toString('utf8')
    },
    writeText: async (target, text) => { writes.push(target.targetKey); files.set(target.targetKey, Buffer.from(text, 'utf8')) },
  }
  if (bytes) fs.writeBytes = async (target, data) => { writes.push(target.targetKey); files.set(target.targetKey, Buffer.from(data)) }
  return fs
}

test('附带文件：路径安全、不重复、内容按随附的 SHA-256 核对，不合格整份拒绝', () => {
  const item = (path, data = 'x') => ({ path, sha256: digestOf(data), content: Buffer.from(data).toString('base64') })
  const ok = filesOf({ files: [item('scripts/a.py', 'print(1)'), item('b.md')] }, 'demo')
  assert.deepEqual(ok.map(f => f.path), ['scripts/a.py', 'b.md'])
  assert.equal(ok[0].content.toString(), 'print(1)')
  const bad = [
    {},
    { files: 'x' },
    { files: [item('/etc/passwd')] },
    { files: [item('../x')] },
    { files: [item('a/../../x')] },
    { files: [item('a//b')] },
    { files: [item('a\\b')] },
    { files: [item('SKILL.md')] },
    { files: [item('a.md'), item('a.md')] },
    { files: [{ ...item('a.md'), sha256: digestOf('别的') }] },
    { files: [{ ...item('a.md'), sha256: 'short' }] },
    { files: Array.from({ length: 1001 }, (_, i) => item(`f${i}.md`)) },
  ]
  for (const body of bad) assert.throws(() => filesOf(body, 'demo'), SkillCatalogError, JSON.stringify(body).slice(0, 80))
})

test('files 配置：默认 session；cache 要绝对目录', () => {
  assert.deepEqual(filesConfigOf(undefined), { kind: 'session' })
  assert.deepEqual(filesConfigOf({ kind: 'cache', root: '/x/cache' }), { kind: 'cache', root: '/x/cache' })
  assert.throws(() => filesConfigOf({ kind: 'cache', root: 'relative' }))
  assert.throws(() => filesConfigOf({ kind: 'cache' }))
  assert.throws(() => filesConfigOf({ kind: 'other' }))
})

test('桌面端缓存：按摘要落在 <root>/<技能名>/<摘要前 16 位>，二进制原样、文件只读；同一版只取一次，别的会话直接用', async (t) => {
  const cacheRoot = tempDir(t)
  const skill = skillAt('doc-outline', 1)
  const io = counting()
  const dir = await placeSkillFiles({}, { kind: 'cache', root: cacheRoot }, skill, io)
  assert.equal(dir, join(cacheRoot, 'doc-outline', skill.digest.slice(0, 16)))
  assert.deepEqual(readFileSync(join(dir, 'assets/t.docx')), TEMPLATE)
  assert.equal(readFileSync(join(dir, 'scripts/outline.py'), 'utf8'), "print('hi')\n")
  assert.equal(statSync(join(dir, 'scripts/outline.py')).mode & 0o222, 0, '缓存里的文件是只读的')
  assert.deepEqual(readdirSync(join(cacheRoot, 'doc-outline')), [skill.digest.slice(0, 16)], '暂存目录改名过去了，没留下')

  const again = await placeSkillFiles({}, { kind: 'cache', root: cacheRoot }, skill, io)
  assert.equal(again, dir)
  assert.equal(io.calls(), 1, '另一段会话加载同一版不再向业务服务要文件')
})

test('桌面端缓存：同名技能留最近两版，刚落的那版一定在；落到一半扔下的暂存目录过一小时清掉', async (t) => {
  const cacheRoot = tempDir(t)
  const config = { kind: 'cache', root: cacheRoot }
  const versions = [1, 2, 3].map(seed => skillAt('doc-outline', seed))
  const old = Date.now() / 1000 - 7200
  for (const [index, skill] of versions.slice(0, 2).entries()) {
    const dir = await placeSkillFiles({}, config, skill, counting())
    utimesSync(dir, old + index, old + index)
  }
  const staging = join(cacheRoot, 'doc-outline', '.staging-left')
  mkdirSync(staging)
  utimesSync(staging, old, old)
  const newest = await placeSkillFiles({}, config, versions[2], counting())
  await new Promise(resolve => setTimeout(resolve, 100))  // 清旧版本在后台
  const left = readdirSync(join(cacheRoot, 'doc-outline')).sort()
  assert.deepEqual(left, [versions[1], versions[2]].map(s => s.digest.slice(0, 16)).sort())
  assert.ok(existsSync(newest))
})

test('云端会话工作区：经文件服务写进 .knowwork-skill-files/<技能名>/<摘要前 16 位>，二进制按字节写，最后写标记；标记对得上不再写', async () => {
  const fs = memoryFs()
  const skill = skillAt('doc-outline', 1)
  const cwd = '/sessions/s-1'
  const io = counting()
  const dir = await placeSkillFiles({}, { kind: 'session' }, skill, { ...io, fs, cwd })
  assert.equal(dir, `/sessions/s-1/${SESSION_DIR}/doc-outline/${skill.digest.slice(0, 16)}`)
  assert.deepEqual(fs.files.get(`${dir}/assets/t.docx`), TEMPLATE)
  assert.equal(fs.writes.at(-1), `${dir}/.knowwork-skill-digest`, '标记最后写：写到一半断了下次会重写')

  // 宿主重启后（内存里的记录没了）凭标记认出已经写过
  const again = await placeSkillFiles({}, { kind: 'session' }, skill, { ...io, fs, cwd })
  assert.equal(again, dir)
  assert.equal(io.calls(), 1)
})

test('云端：同一段会话里同一版并发加载只落一次；落不成的下次再试', async () => {
  const fs = memoryFs()
  const skill = skillAt('doc-outline', 1)
  const root = {}
  let calls = 0
  let fail = true
  const io = { fs, cwd: '/sessions/s-1', fetchFiles: async () => { calls += 1; if (fail) throw new Error('业务服务不可达'); return FILES } }
  await assert.rejects(placeSkillFiles(root, { kind: 'session' }, skill, io))
  fail = false
  const [a, b] = await Promise.all([1, 2].map(() => placeSkillFiles(root, { kind: 'session' }, skill, io)))
  assert.equal(a, b)
  assert.equal(calls, 2, '失败那次不记住，再加载重取一次；并发的两次共用一次')
})

test('写不了二进制的文件服务：文本照写，遇到二进制整个这次落不成；没有会话工作区也落不成', async () => {
  const skill = skillAt('doc-outline', 1)
  const textOnly = memoryFs({ bytes: false })
  await assert.rejects(placeSkillFiles({}, { kind: 'session' }, skill, { ...counting(), fs: textOnly, cwd: '/sessions/s-1' }), /二进制/)
  const plain = await placeSkillFiles({}, { kind: 'session' }, skill,
    { ...counting([{ path: 'a.md', content: Buffer.from('说明') }]), fs: textOnly, cwd: '/sessions/s-1' })
  assert.ok(plain.endsWith(skill.digest.slice(0, 16)))
  await assert.rejects(placeSkillFiles({}, { kind: 'session' }, skill, { ...counting(), fs: memoryFs() }), /会话工作区/)
})

test('业务服务说没有文件：不建目录，返回 undefined（提供方据此报「只有说明」）', async (t) => {
  const cacheRoot = tempDir(t)
  assert.equal(await placeSkillFiles({}, { kind: 'cache', root: cacheRoot }, skillAt('a', 1), counting([])), undefined)
  assert.equal(existsSync(join(cacheRoot, 'a')), false)
  assert.equal(await placeSkillFiles({}, { kind: 'session' }, skillAt('b', 1),
    { ...counting([]), fs: memoryFs(), cwd: '/sessions/s-1' }), undefined)
})
