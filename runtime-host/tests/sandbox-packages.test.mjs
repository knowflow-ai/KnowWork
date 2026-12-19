/**
 * 会话沙箱镜像里装的 Node 包（deploy/docker/sandbox/dsh，镜像按它的锁文件 npm ci）要和宿主对得上：
 * - 官方包（dsh-ssh 辅助程序、PTC 启动脚本、会话沙箱守护进程 dsh-environment、dsh-tools）和宿主锁定的 DSH 同一版：
 *   宿主连进容器前按本机同版本文件的摘要核对辅助程序，对不上流式执行连不上；守护进程和宿主的执行环境客户端是一对协议；
 * - 两份锁里共有的包（cordis 这类官方依赖）版本一样：沙箱那份以宿主的锁为起点生成，升级 DSH 后宿主的锁变了而沙箱没重新
 *   生成，这里就红（之前不锁版本，沙箱现装到的上游依赖和宿主测过的不是一版）；
 * - sucrase 和页面上插件界面运行时用的同一版（web/package.json）：智能体在沙箱里自查编译插件界面，编译器不同版本查不准。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (path) => JSON.parse(readFileSync(join(REPO, path), 'utf8'))

const host = read('runtime-host/package.json')
const hostLock = read('runtime-host/package-lock.json')
const sandbox = read('deploy/docker/sandbox/dsh/package.json')
const sandboxLock = read('deploy/docker/sandbox/dsh/package-lock.json')

test('沙箱里的官方包和宿主锁定的 DSH 同一版', () => {
  const dsh = host.dependencies['@deepseek-ai/dsh']
  const official = Object.entries(sandbox.dependencies).filter(([name]) => name.startsWith('@deepseek-ai/'))
  assert.ok(official.length > 0)
  for (const [name, version] of official) assert.equal(version, dsh, name)
})

test('沙箱的锁和宿主的锁共有的包版本一样', () => {
  const different = Object.entries(sandboxLock.packages)
    .filter(([path]) => path !== '' && path in hostLock.packages)
    .filter(([path, entry]) => entry.version !== hostLock.packages[path].version)
    .map(([path, entry]) => `${path}：沙箱 ${entry.version}，宿主 ${hostLock.packages[path].version}`)
  assert.deepEqual(different, [], '以 runtime-host/package-lock.json 为起点重新生成沙箱的锁（见 deploy/docker/sandbox.Dockerfile）')
})

test('锁文件和声明的依赖一致', () => {
  assert.deepEqual(sandboxLock.packages[''].dependencies, sandbox.dependencies)
})

test('沙箱里的 sucrase 和页面上插件界面运行时同一版', () => {
  assert.equal(sandbox.dependencies.sucrase, read('web/package.json').dependencies.sucrase)
})
