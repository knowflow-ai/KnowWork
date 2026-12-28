/**
 * 插件的后端（方案 tech-design-plugin-redesign §5.1、§5.3）：办事的方法写在一个官方服务里（TypertRemoteService，给页面调的用官方
 * Remote 标出），整台宿主只装一份，和有没有对话无关；页面直接调它，插件给智能体的工具也调它（官方 dsh-doc 的 user-actions.md：
 * 一个操作，两个调用方）。
 *
 * - 装：清单 knowwork.backend 写明哪一行是后端（module）、它提供的服务名（service）。这一行从按对话装的条目里拿出来，直接挂进官方
 *   加载器；用官方条目的 isolate 按安装包摘要隔开，同名插件的几个版本、不同插件用了同一个服务名都不撞。其余的行带同一个 isolate，
 *   工具里 ctx.<服务名> 拿到的就是自己这一版的后端。
 * - 调：不挂官方网关（它按「一台机器一个主人」判断权限）。业务服务认过登录、核对过插件对他生效后调 /v1/plugin-remote，带上这个人和
 *   替他签的短期插件数据令牌；这里只放行标了 Remote 的方法。调用期间调用者是这个人，插件数据按他存取，并算作「界面发起」
 *   （数据表里 uiOnly 的那几步认它）。
 *
 * 桌面端的本机宿主只有一个用户、插件由官方插件管理器整包装，不用上面的装法：页面经桌面端主进程来调（createLocalBackends），
 * 按清单找到那一行提供的服务，放行规则、大小上限、界面发起的标记和上面一样；插件数据的令牌按包名向主进程换，不用带。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { symbols } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { HostError, requireString } from './intake.mjs'
import { runAsOwner } from './multi-user/caller.mjs'
import { packageOf } from './plugin-data.mjs'
import { asUiCall } from './ui-calls.mjs'

const TIMEOUT_MS = 120_000
const MAX_ARGUMENT_BYTES = 256 * 1024
const MAX_RESULT_BYTES = 8 * 1024 * 1024
const NO_BACKEND = '这个插件没有给页面用的后端'

/** 清单里声明的后端；没有是 undefined（业务服务上传时查过写法，这里只认形状） */
export function backendOf(manifest) {
  const spec = manifest?.knowwork?.backend
  return typeof spec?.module === 'string' && typeof spec?.service === 'string' ? spec : undefined
}

/**
 * 把后端那一行挂进加载器，交回剩下按对话装的行。没声明后端的原样交回。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ manifest: object, alias: string, digest: string, rows: object[] }} upload alias 是按摘要的包名
 * @returns {Promise<{ rows: object[], backend?: { entryId: string, service: string } }>}
 */
export async function mountBackend(ctx, { manifest, alias, digest, rows }) {
  const spec = backendOf(manifest)
  if (spec === undefined) return { rows }
  const module = alias + spec.module.slice(manifest.name.length)
  const row = rows.find(item => item.name === module)
  if (row === undefined) throw new Error(`配置补丁里没有清单声明的后端 ${spec.module}`)
  const isolate = { [spec.service]: `kw-up-${digest}` }
  const entryId = await ctx.loader.create({ ...row, isolate: { ...row.isolate, ...isolate } })
  const backend = { entryId, service: spec.service }
  await ctx.loader.await()
  if (serviceOf(ctx, backend) === undefined) {
    const reason = await failureOf(ctx.loader.resolve(entryId).fiber)
    await unmountBackend(ctx, backend)
    throw new Error(`后端没有起来：${reason ?? `没有提供服务 ${spec.service}`}`)
  }
  return {
    rows: rows.filter(item => item !== row).map(item => ({ ...item, isolate: { ...item.isolate, ...isolate } })),
    backend,
  }
}

/** 没激活的原因，读法同官方插件清单（dsh-host-plugin-inventory）；还在等别的服务的没有 */
async function failureOf(fiber) {
  if (fiber === undefined) return '代码没有加载进来'
  try {
    await fiber.await()
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export async function unmountBackend(ctx, backend) {
  await ctx.loader.remove(backend.entryId)
}

function serviceOf(ctx, backend) {
  return ctx.loader.resolve(backend.entryId).fiber?.ctx.get(backend.service)
}

/** 标了 Remote、一次一答的方法（流式的页面用不了） */
const directMethods = service => remoteMethods(service[symbols.original] ?? service).filter(item => item.mode === undefined)

/** 后端给页面用的方法名；没有这个服务是 undefined。试装时交给业务服务，上架的人看得到 */
export function pageMethods(service) {
  return service === undefined ? undefined : directMethods(service).map(item => item.exportName ?? item.method).sort()
}

function callOf(body) {
  const method = requireString(body.method, 'method')
  const args = body.args ?? []
  if (!Array.isArray(args)) throw new HostError(400, 'invalid_request', 'args 要是一个数组')
  if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGUMENT_BYTES) throw new HostError(413, 'invalid_request', '参数太大')
  return { method, args }
}

/** 云端：这次是谁在调，和替他签的插件数据令牌 */
function callerOf(body) {
  const { workspaceId, userId } = body.owner ?? {}
  return {
    token: requireString(body.token, 'token'),
    owner: { workspaceId: requireString(workspaceId, 'owner.workspaceId'), userId: requireString(userId, 'owner.userId') },
  }
}

/** 到点就不等了：方法本身停不下来，结果丢掉 */
function withTimeout(task, ms) {
  let timer
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`超过 ${ms / 1000} 秒没有结果`)), ms)
  })
  return Promise.race([task, late]).finally(() => clearTimeout(timer))
}

/**
 * 页面调后端的一个方法。方法自己抛的错交回 { error }（给页面显示），别的抛 HostError。
 * @param {{ name: string, backend?: { entryId: string, service: string } }} upload 装好的插件（uploaded-plugins.mjs 的 ensure）
 */
export async function callBackend(ctx, upload, body, { timeoutMs = TIMEOUT_MS } = {}) {
  const call = callOf(body)
  const { token, owner } = callerOf(body)
  if (upload.backend === undefined) throw new HostError(404, 'backend_unavailable', NO_BACKEND)
  return invoke(serviceOf(ctx, upload.backend), call, run => runAsOwner(owner, () => asUiCall(run, token)), timeoutMs)
}

/**
 * 桌面端本机宿主：({ plugin, method, args }) => 同 callBackend 的结果。
 * @param {() => string} profileDir 配置档目录（插件装在它的 node_modules 里）
 */
export function createLocalBackends(ctx, profileDir, { timeoutMs = TIMEOUT_MS } = {}) {
  return async body => {
    const plugin = requireString(body.plugin, 'plugin')
    const call = callOf(body)
    // 包名先和在跑的行对上再拿去拼路径
    const running = [...ctx.loader.entries()].filter(entry => packageOf(entry.options.name ?? '') === plugin)
    if (running.length === 0) throw new HostError(404, 'plugin_unavailable', `插件 ${plugin} 还没有在这台电脑上运行，稍等一下再试`)
    const spec = backendOf(JSON.parse(readFileSync(join(profileDir(), 'node_modules', plugin, 'package.json'), 'utf8')))
    if (spec === undefined) throw new HostError(404, 'backend_unavailable', NO_BACKEND)
    const row = running.find(entry => entry.options.name === spec.module)
    return invoke(row?.fiber?.ctx.get(spec.service), call, run => asUiCall(run), timeoutMs)
  }
}

/** 转不成 JSON 的（函数、bigint、循环引用）是 undefined */
function jsonOf(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

async function invoke(service, { method, args }, within, timeoutMs) {
  if (service === undefined) throw new HostError(503, 'backend_unavailable', '插件的后端没有在运行')
  const marker = directMethods(service).find(item => (item.exportName ?? item.method) === method)
  if (marker === undefined) throw new HostError(404, 'method_unavailable', `插件没有给页面用的方法 ${method}`)
  let value
  try {
    value = await withTimeout(within(async () => service[marker.method](...args)), timeoutMs)
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  const raw = jsonOf(value ?? null)
  if (raw === undefined) return { error: `${method} 的结果不能转成 JSON` }
  if (Buffer.byteLength(raw) > MAX_RESULT_BYTES) return { error: `${method} 的结果太大，请分页取` }
  return { value: value ?? null }
}
