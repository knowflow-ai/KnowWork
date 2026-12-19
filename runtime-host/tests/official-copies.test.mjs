/**
 * 照抄的官方实现（official-copies.json）和装着的官方包一致：DSH 升级后官方源码变了，这里红，列出该对照同步的副本。
 * 修法见失败信息：对照官方改动同步副本（或确认不用改），再在仓库根跑 node runtime-host/scripts/official-copies.mjs --host runtime-host --update。
 */
import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { checkCopies, digest, report, sourceText } from '../scripts/official-copies.mjs'

test('照抄的官方实现都和登记时一致', async () => {
  const result = await checkCopies()
  const problems = result.changed.length + result.missing.length + result.orphaned.length
  assert.equal(problems, 0, report(result))
})

test('登记的每一项都写明了来源、摘要和副本', async () => {
  const manifest = JSON.parse(await readFile(new URL('../official-copies.json', import.meta.url), 'utf8'))
  assert.ok(manifest.copies.length > 0)
  for (const entry of manifest.copies) {
    assert.match(entry.source, /^@deepseek-ai\/dsh[a-z0-9-]*\//, JSON.stringify(entry))
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, JSON.stringify(entry))
    assert.ok(Array.isArray(entry.copies) && entry.copies.length > 0, JSON.stringify(entry))
  }
})

test('只比对一行时按开头认那一行，认不出或不止一行算找不到', () => {
  const text = "const A = {\n  'a': { x: 1 },\n  'ab': { x: 2 },\n}"
  assert.equal(sourceText(text, "'a':"), "  'a': { x: 1 },")
  assert.equal(sourceText(text, "'c':"), undefined)
  assert.equal(sourceText("  'a': 1\n  'a': 2", "'a':"), undefined)
  assert.equal(sourceText(text, undefined), text)
})

test('按函数比对时取到同样缩进的右花括号为止，找不到结尾算找不到', () => {
  const text = 'a\nexport function f(x) {\n  if (x) {\n    return 1\n  }\n  return 2\n}\nexport function g() {}\n'
  assert.equal(sourceText(text, 'export function f(', true), 'export function f(x) {\n  if (x) {\n    return 1\n  }\n  return 2\n}')
  const method = 'class A {\n  async m() {\n    x()\n  }\n  n() {}\n}'
  assert.equal(sourceText(method, 'async m(', true), '  async m() {\n    x()\n  }')
  assert.equal(sourceText('function f() {\n  x()', 'function f(', true), undefined)
})

test('官方源码变了、没了，副本删了，都报出来并指到我们的文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kw-official-copies-'))
  try {
    const host = join(root, 'host')
    const pkg = join(host, 'node_modules', '@deepseek-ai', 'dsh-demo', 'src')
    await mkdir(pkg, { recursive: true })
    await mkdir(join(root, 'web'), { recursive: true })
    await writeFile(join(root, 'web', 'Row.tsx'), '')
    await writeFile(join(pkg, 'Row.tsx'), 'v2')
    await writeFile(join(pkg, 'icons.ts'), "  'a': 1\n")
    const entries = [
      { source: '@deepseek-ai/dsh-demo/src/Row.tsx', sha256: digest('v1'), copies: ['web/Row.tsx'] },
      { source: '@deepseek-ai/dsh-demo/src/icons.ts', excerpt: "'a':", sha256: digest("  'a': 1"), copies: ['web/Row.tsx'] },
      { source: '@deepseek-ai/dsh-demo/src/Gone.tsx', sha256: digest('x'), copies: ['web/Gone.tsx'] },
    ]
    await writeFile(join(host, 'official-copies.json'), JSON.stringify({ dsh: '0.0.1', copies: entries }))
    const result = await checkCopies({ hostRoot: host, repoRoot: root })
    assert.deepEqual(result.changed.map((item) => item.label), ['@deepseek-ai/dsh-demo/src/Row.tsx'])
    assert.deepEqual(result.changed[0].copies, ['web/Row.tsx'])
    assert.equal(result.changed[0].sha256, digest('v2'))
    assert.deepEqual(result.missing.map((item) => item.label), ['@deepseek-ai/dsh-demo/src/Gone.tsx'])
    assert.deepEqual(result.orphaned.map((item) => item.copy), ['web/Gone.tsx'])
    const text = report(result)
    assert.match(text, /官方改了：@deepseek-ai\/dsh-demo\/src\/Row\.tsx/)
    assert.match(text, /对照同步：web\/Row\.tsx/)
    assert.match(text, /--update/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
