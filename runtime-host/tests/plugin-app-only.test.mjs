/**
 * 只给界面的操作（plugin-app-only.mjs）读配置档里插件清单的时机：第一个智能体创建时读一次；桌面端运行中换了插件
 * （插件桥重新组合以后发 PLUGINS_RELOADED）再读，新装的挡住、卸掉的不算。起真宿主的端到端在 plugin-ui.test.mjs。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APP_ONLY_REASON, PLUGINS_RELOADED, apply, isAppOnly } from '../plugins/dsh-host/src/plugin-app-only.mjs'

function profileWith(t, plugins) {
  const dir = mkdtempSync(join(tmpdir(), 'kw-app-only-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const install = (entries) => {
    for (const [name, appOnlyTools] of Object.entries(entries)) {
      mkdirSync(join(dir, 'node_modules', name), { recursive: true })
      writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, knowwork: { appOnlyTools } }))
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: Object.keys(entries) } } }))
  }
  install(plugins)
  return { dir, install }
}

function fakeHost(profileDir) {
  const listeners = new Map()
  let guard
  const ctx = {
    get: name => (name === 'profileContext' ? { dir: profileDir } : undefined),
    logger: { warn() {} },
    tools: { guard: fn => { guard = fn }, get: name => ({ name }) },
    on: (name, fn) => { listeners.set(name, fn) },
  }
  const created = async () => {
    const denied = []
    await listeners.get('agent/created')({ agent: { ctx: { tools: { restrict: ({ deny }) => denied.push(...deny) } } } })
    return denied
  }
  return { ctx, created, reloaded: () => listeners.get(PLUGINS_RELOADED)(), guard: name => guard({ name }) }
}

test('桌面端运行中换了插件：收到 PLUGINS_RELOADED 重读清单，新装的只给界面的操作挡住、卸掉的不算', async (t) => {
  const profile = profileWith(t, { '@kw-test/desk': ['desk_confirm'] })
  const host = fakeHost(profile.dir)
  apply(host.ctx)
  assert.deepEqual(await host.created(), ['desk_confirm'], '第一个智能体创建时读清单，模型看不到')
  assert.equal(host.guard('desk_confirm'), APP_ONLY_REASON('desk_confirm'))

  // 运行中卸掉审查台、装上报销台账（主进程改好配置档的组合包清单）
  profile.install({ '@kw-test/expense': ['expense_approve'] })
  assert.equal(isAppOnly('expense_approve'), false, '没收到事件之前还是旧清单（官方重新组合不会重跑这个插件）')

  await host.reloaded()
  assert.equal(host.guard('expense_approve'), APP_ONLY_REASON('expense_approve'), '新插件只给界面的操作模型调不动')
  assert.equal(host.guard('desk_confirm'), undefined, '卸掉的插件不再算')
  assert.deepEqual(await host.created(), ['expense_approve'], '之后新开的智能体按新清单收窄')
})
