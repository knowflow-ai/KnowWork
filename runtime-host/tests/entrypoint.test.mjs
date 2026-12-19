// 运行时宿主容器入口（deploy/runtime-host/entrypoint.sh）装配配置档：开源那几层照模板；扩展的镜像（例如带在线编辑插件的
// 运行时宿主）经 KNOWWORK_HOST_BUNDLES 多挂几层，包装在 $APP_DIR/node_modules 下，排在开源那几层之后（同 scripts/dev_stack.py）。
// 真的跑入口脚本，dsh 换成一个只把装好的配置档报出来的假命令。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const ENTRYPOINT = join(ROOT, 'deploy', 'runtime-host', 'entrypoint.sh')

/**
 * 一份装好的镜像目录。bundleManifest 是 host-bundle/package.json 的内容（官方包清单 knowwork.profilePackages 在里面）：
 * 默认一份不列官方包的；null 不放这个文件；字符串原样写进去（用来造读不了的清单）。installed 是镜像里装了的包名。
 */
function app({ bundleManifest = { name: '@knowwork/dsh-host-bundle', knowwork: { profilePackages: [] } }, installed = [] } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'kw-entrypoint-'))
  const dir = join(base, 'app')
  mkdirSync(join(dir, 'profile'), { recursive: true })
  for (const name of ['package.json', 'cordis.yml', 'cordis.patch.yml', 'pnpm-workspace.yaml']) {
    copyFileSync(join(ROOT, 'runtime-host', 'profile', name), join(dir, 'profile', name))
  }
  mkdirSync(join(dir, 'plugins', 'dsh-host'), { recursive: true })
  mkdirSync(join(dir, 'plugins', 'host-bundle'), { recursive: true })
  if (bundleManifest !== null) {
    const text = typeof bundleManifest === 'string' ? bundleManifest : JSON.stringify(bundleManifest)
    writeFileSync(join(dir, 'plugins', 'host-bundle', 'package.json'), text)
  }
  for (const name of ['@knowwork/office-host', ...installed]) {
    mkdirSync(join(dir, 'node_modules', name), { recursive: true })
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name }))
  }
  // 假的 dsh：把装好的配置档报出来就退出
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
  const dsh = join(dir, 'node_modules', '.bin', 'dsh')
  writeFileSync(dsh, '#!/bin/sh\ncat "$DSH_HOME/profiles/knowwork-host/package.json"\n')
  chmodSync(dsh, 0o755)
  const token = join(base, 'host_token')
  writeFileSync(token, 'h'.repeat(40))
  return { dir, home: join(base, 'dsh'), token }
}

function start(where, extra = {}) {
  const out = execFileSync('sh', [ENTRYPOINT], {
    env: { PATH: process.env.PATH, KNOWWORK_APP_DIR: where.dir, DSH_HOME: where.home,
      KNOWWORK_HOST_TOKEN_FILE: where.token, ...extra },
    encoding: 'utf8',
  })
  return JSON.parse(out).dsh.profile.bundles
}

const template = () => JSON.parse(readFileSync(join(ROOT, 'runtime-host', 'profile', 'package.json'), 'utf8')).dsh.profile.bundles

test('the open layers come from the template unchanged', () => {
  assert.deepEqual(start(app()), template())
})

test('an extension image adds its own layers after the open ones', () => {
  const where = app()
  const bundles = start(where, { KNOWWORK_HOST_BUNDLES: ' @knowwork/office-host ' })
  assert.deepEqual(bundles, [...template(), '@knowwork/office-host'])
  const linked = join(where.home, 'profiles', 'knowwork-host', 'node_modules', '@knowwork', 'office-host')
  assert.equal(realpathSync(linked), realpathSync(join(where.dir, 'node_modules', '@knowwork', 'office-host')))
})

test('a layer that is not installed stops the host with a reason', () => {
  assert.throws(() => start(app(), { KNOWWORK_HOST_BUNDLES: '@knowwork/missing' }), /missing/)
})

test('the official packages the bundle lists are linked into the profile', () => {
  const where = app({
    bundleManifest: { name: '@knowwork/dsh-host-bundle', knowwork: { profilePackages: ['@deepseek-ai/dsh-im'] } },
    installed: ['@deepseek-ai/dsh-im'],
  })
  start(where)
  const linked = join(where.home, 'profiles', 'knowwork-host', 'node_modules', '@deepseek-ai', 'dsh-im')
  assert.equal(realpathSync(linked), realpathSync(join(where.dir, 'node_modules', '@deepseek-ai', 'dsh-im')))
})

// 清单读不了时不能一个官方包都不链就照样起来：个人助理要到用的时候才坏，看不出原因
test('a bundle manifest that cannot be read stops the host with a reason', () => {
  assert.throws(() => start(app({ bundleManifest: null })), /profilePackages/)
  assert.throws(() => start(app({ bundleManifest: '{ not json' })), /profilePackages/)
})

test('an official package the bundle lists but the image lacks stops the host with a reason', () => {
  const where = app({ bundleManifest: { name: '@knowwork/dsh-host-bundle', knowwork: { profilePackages: ['@deepseek-ai/dsh-im'] } } })
  assert.throws(() => start(where), /dsh-im/)
})
