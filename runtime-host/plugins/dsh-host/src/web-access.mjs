/**
 * 联网搜索（预置插件「联网搜索」）的提供方：给官方网页服务 ctx.web（dsh-web）登记一个搜索、一个读取，id 都是 knowwork，两端同一份。
 * 模型用的工具是官方 dsh-tool-web 的 web_search、web_fetch（在预设里，开了插件的会话才有），这里只决定「去哪里搜、在哪里读」：
 *
 * - 搜索：回调业务服务（KNOWWORK_WEB_BASE_URL 的 /search），由它用本空间选的服务商、本空间的 Key 去搜。宿主不知道是哪一家、没有 Key；
 * - 读取：看这段会话的插件设置（合同的 pluginSettings["web-search"].fetch）：
 *   - remote：同样回调业务服务（/fetch），交给服务商读；
 *   - local（默认）：自己抓，代码是官方 dsh-web-fetch-http 的 HttpFetchProvider，在这段对话的执行环境里跑。环境层用 localFetch 说明在哪：
 *     process：就在宿主进程里（本机宿主，用户自己的电脑）；
 *     sandbox：在会话容器里（服务端宿主）。服务端宿主多人共用，所在的网络里是业务服务的内部接口，读取不能从宿主进程发出；
 *     容器里模型本来就能用 curl，不多开口子。
 *
 * 是哪段对话在用：照官方 dsh-web-deepseek-api 用 ctx.agents.currentInitiator()（子 Agent 归到根会话），令牌是根会话的工具令牌。
 * 用户原话的取法也照它的 latestUserQuestion；带不带、截多长由业务服务定。
 */

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { WebError } from '@deepseek-ai/dsh-web'
import { Config as FetchConfig, HttpFetchProvider } from '@deepseek-ai/dsh-web-fetch-http'
import { withSession } from './session-environment.mjs'
import { pluginSettingsOf, resolveRootSession } from './state.mjs'

export const name = 'knowwork-web-access'

export const PLUGIN_KEY = 'web-search'
export const PROVIDER_ID = 'knowwork'
const TIMEOUT_MS = { '/search': 55_000, '/fetch': 45_000 }
const MAX_QUESTION = 4000 // 同业务服务 websearch/api.py 的上限
/** 沙箱镜像里官方包装在哪（deploy/docker/sandbox/dsh）；宿主测试的沙箱替身在本机起守护进程，改成宿主自己的 */
const SANDBOX_MODULES = '/opt/dsh-ssh/node_modules'

/**
 * 在会话容器里用 node 跑的读取脚本：官方提供方照原样用。官方的请求走进程级 dispatcher，开了出网代理的部署（容器里有代理
 * 环境变量）先给它依赖的那份 undici 装上认环境变量的代理。结果写文件：守护进程的 exec 只留标准输出最后一小段，装不下正文。
 */
const FETCH_SCRIPT = `
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [modules, url, output] = process.argv.slice(1)
const entry = modules + '/@deepseek-ai/dsh-web-fetch-http/lib/index.js'
let result
try {
  if (['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].some((key) => process.env[key])) {
    const undici = createRequire(entry)('undici')
    undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent())
  }
  const { Config, HttpFetchProvider } = await import(pathToFileURL(entry).href)
  result = await new HttpFetchProvider(Config({})).fetch({ url })
} catch (error) {
  result = { error: { code: typeof error?.code === 'string' ? error.code : 'WEB_PROVIDER_ERROR', message: String(error?.message ?? error) } }
}
writeFileSync(output, JSON.stringify(result), { mode: 0o600 })
`

/** 在守护进程里跑（只能用 env 上的接口，不能引用外面的变量）：起 node 读网页，把结果文件读回来、删掉 */
async function fetchInSandbox(request, env) {
  const ran = await env.exec(['node', '--use-system-ca', '--input-type=module', '-e', request.script,
    request.modules, request.url, request.output], { cwd: env.cwd })
  try {
    return { result: await env.fs.readFile(request.output, 'utf8') }
  } catch {
    return { failure: ran.stderr.slice(-500) || `exit ${ran.exitCode ?? ran.signal}` }
  } finally {
    await env.fs.rm(request.output, { force: true })
  }
}

const SANDBOX_RESULT = z.union([z.object({ result: z.string() }), z.object({ failure: z.string() })])
const BODY = z.object({ kind: z.enum(['html', 'text']), content: z.string() })
const FETCHED = z.object({ url: z.string(), statusCode: z.number(), body: BODY, truncated: z.boolean() })
const FETCH_FAILED = z.object({ error: z.object({ code: z.string(), message: z.string() }) })
const SOURCE = z.object({
  url: z.string().min(1), title: z.string().optional(), snippet: z.string().optional(), summary: z.string().optional(),
  publishedAt: z.string().optional(),
})
const SEARCHED = z.object({ sources: z.array(SOURCE), content: z.string().optional() })

/** 最近一条用户自己写的话（照官方 dsh-web-deepseek-api 的 latestUserQuestion） */
function latestUserQuestion(session) {
  const prompt = session.deriveMessages().findLast((message) => message.role === 'user' && message.source.kind === 'user')
  if (prompt === undefined) return ''
  const text = typeof prompt.content === 'string' ? prompt.content
    : prompt.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  return text.slice(0, MAX_QUESTION)
}

/** 业务服务回的东西不是说好的样子：不当成「没有结果」 */
function parsed(schema, value) {
  const checked = schema.safeParse(value)
  if (!checked.success) throw new WebError('联网服务返回的内容不完整，请稍后再试', 'WEB_PROVIDER_ERROR')
  return checked.data
}

/** localFetch 是 sandbox 时还要官方执行环境登记表，由那一端的配置行自己声明（inject: [environments]）：本机宿主不要它 */
export const inject = ['web', 'agents']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ localFetch: 'process' | 'sandbox', baseUrl?: string, sandboxModules?: string }} config
 */
export function apply(ctx, config) {
  if (!['process', 'sandbox'].includes(config?.localFetch)) throw new Error('web-access: localFetch 要是 process 或 sandbox')
  const baseUrl = (config.baseUrl ?? process.env.KNOWWORK_WEB_BASE_URL ?? '').replace(/\/+$/, '')
  const modules = config.sandboxModules ?? process.env.KNOWWORK_SANDBOX_DSH_MODULES ?? SANDBOX_MODULES

  /** 正在用网页工具的这段对话：根会话的状态，和发起的那个 Agent 的会话 */
  function current() {
    const session = ctx.agents.currentInitiator()?.session
    const root = session === undefined ? undefined : resolveRootSession(session)
    if (root === undefined) throw new WebError('联网搜索只能在对话里用', 'WEB_PROVIDER_ERROR')
    return { session, root }
  }

  async function callback(path, root, body, signal) {
    const token = root.toolAccess?.token
    if (baseUrl === '' || token === undefined) throw new WebError('联网服务没有接上，请联系管理员', 'WEB_PROVIDER_UNAVAILABLE')
    const deadline = AbortSignal.timeout(TIMEOUT_MS[path])
    let response, answer
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method: 'POST', body: JSON.stringify(body),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
      })
      answer = await response.json()
    } catch (error) {
      if (signal?.aborted) throw new WebError('web request aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(deadline.aborted ? '联网服务响应超时，请稍后再试' : '联网服务连不上，请稍后再试', 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if (!response.ok) {
      throw new WebError(answer?.error?.message ?? `联网服务出错（HTTP ${response.status}）`, 'WEB_PROVIDER_ERROR')
    }
    return answer
  }

  const official = config.localFetch === 'process' ? new HttpFetchProvider(FetchConfig({})) : undefined
  const sandboxFetch = config.localFetch === 'sandbox' ? ctx.environments.define(fetchInSandbox, { result: SANDBOX_RESULT }) : undefined

  async function readInSandbox(root, url, signal) {
    const request = { script: FETCH_SCRIPT, modules, url, output: `/tmp/kw-web-${randomUUID()}.json` }
    let ran
    try {
      ran = await withSession(ctx.environments, root.id, (handle) =>
        sandboxFetch(handle, request, { signal: signal ?? AbortSignal.timeout(TIMEOUT_MS['/fetch']), awaitStop: true }))
    } catch (error) {
      if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError('这段对话的执行环境连不上，读不了网页', 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if ('failure' in ran) {
      ctx.logger.warn('session %s: web fetch in sandbox failed: %s', root.id, ran.failure)
      throw new WebError('执行环境里读网页的程序没有跑起来，请联系管理员更新沙箱镜像', 'WEB_PROVIDER_ERROR')
    }
    const result = parsed(z.union([FETCHED, FETCH_FAILED]), JSON.parse(ran.result))
    if ('error' in result) throw new WebError(result.error.message, result.error.code) // 官方提供方的错误原样交回
    return result
  }

  ctx.web.registerSearchProvider({
    id: PROVIDER_ID,
    available: () => baseUrl !== '',
    async search(request, signal) {
      const { session, root } = current()
      const found = parsed(SEARCHED, await callback('/search', root, {
        query: request.query, question: latestUserQuestion(session),
        ...request.maxResults === undefined ? {} : { maxResults: request.maxResults },
      }, signal))
      return { ...found, truncated: false }
    },
  })
  ctx.web.registerFetchProvider({
    id: PROVIDER_ID,
    available: () => true,
    async fetch(request, signal) {
      const { root } = current()
      if (pluginSettingsOf(root.id, PLUGIN_KEY)?.fetch === 'remote') {
        return parsed(FETCHED, await callback('/fetch', root, { url: request.url }, signal))
      }
      return official === undefined ? readInSandbox(root, request.url, signal) : official.fetch(request, signal)
    },
  })
}
