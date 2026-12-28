/**
 * 插件数据服务（ctx.pluginData）：上传的插件要留下来的数据（刷新、换设备、下次对话还在）存这里。
 *
 * 数据存在业务服务（/internal/extensions/plugin-data，server 的 plugins/data.py），按「空间 + 人 + 插件 + 键」分开，
 * 不用宿主里官方的插件存储：官方存储一个宿主一个属主，共享宿主里是很多人；本机对话的宿主又在用户电脑上，各存一份的话同一个
 * 插件在网页上和桌面端看到的不一样（方案 tech-design-user-plugins §5.4）。
 *
 * 是哪个插件在存：服务方法里的 this.ctx 是调用方插件的上下文（cordis 的调用方跟踪），从它的配置条目
 * （ctx.fiber.entry.options.name，官方代码也这样取条目）认出包名；插件在代码里另起的子插件没有自己的条目，往上找父级。
 * 插件不用、也不能自报插件名。同一个宿主进程里的插件本来隔不开，按插件分开是为了不撞键、插件删了数据跟着清；
 * 真正的边界是人：令牌按人签，存的、读的都是令牌归属那个人的。
 *
 * 令牌：共享宿主里一个插件很多人用，按这次调用是谁的：多用户适配层在工具执行里设的调用者（multi-user/caller.mjs，
 * 界面调操作也带着这段会话的智能体执行），用他这段会话的工具令牌，业务服务按令牌里的空间和人存；页面调插件后端没有对话，
 * 用业务服务替这个人签的短期令牌（plugin-backend.mjs）；两样都没有的调用
 * （插件自己起的定时器之类）没有身份，报错说明。桌面端的本机宿主装着这个人各空间的插件，按插件从哪个空间同步来的换那个
 * 空间的令牌（setPluginDataTokens 交一个按包名取令牌的函数，主进程按受众 plugin-data 与空间换）。
 *
 * 方法（插件开发参考里写的就是这几个）：
 * - 键值（按人）：get(key)、set(key, value)、delete(key)、list(prefix) → [{ key, value }]，按键排序；
 * - 数据表（清单 knowwork.data.tables 里声明的，方案 tech-design-shared-host-plugins 3.5.7）：table(名字) 下 get(id)、
 *   insert(values)、update(id, values, { revision })、delete(id)、query({ where, orderBy, limit, offset 或 after } 或汇总)、history(id)；
 *   跨表的只读 SQL：sql(语句, 参数) → { columns, rows, truncated }；me() → { userId, tier }（调用人对这个插件的档位）。
 *   权限全在业务服务判：按调用人的档位和表的规则。界面发起的调用（ui-calls.mjs 的标记）带请求头 x-knowwork-ui，
 *   字段流转里写了 uiOnly 的那几步（审批）只认它。
 */

import { Service } from '@deepseek-ai/cordis'
import { currentCaller } from './multi-user/caller.mjs'
import { getSession } from './state.mjs'
import { isUiCall, pageToken } from './ui-calls.mjs'
import { realPackage } from './upload-aliases.mjs'

export const name = 'knowwork-plugin-data'

// 本机开发时业务服务的内部端口；部署编排里配成 api 的内部端口（同其余回调地址）
const DEFAULT_BASE_URL = 'http://127.0.0.1:8001/internal/extensions/plugin-data'
const TIMEOUT_MS = 15_000
const MAX_LIST = 10_000

/** 按包名取令牌（桌面端本机宿主）：给了就按它，不按调用者 */
let tokenOf

/** 桌面端本机宿主：(包名) => Promise<令牌>，由它按插件从哪个空间来换、自己缓存到快过期 */
export function setPluginDataTokens(provider) {
  tokenOf = provider
}

/** 模块名（配置条目的 name）→ 包名：@scope/pkg/sub → @scope/pkg，pkg/sub → pkg */
export function packageOf(module) {
  const parts = String(module).split('/')
  return module.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/** 调用方插件的包名：从它的配置条目认，自己没有条目（代码里另起的子插件）就往上找父级。共享宿主按会话装的空间插件
 *  条目里是按摘要的别名（uploaded-plugins.mjs），换回真包名；认不出的别名当作认不出 */
export function callerPackage(ctx) {
  let fiber = ctx?.fiber
  for (let depth = 0; fiber && depth < 32; depth += 1) {
    const module = fiber.entry?.options?.name
    if (typeof module === 'string' && module && !module.startsWith('cordis:')) {
      return realPackage(packageOf(module))
    }
    fiber = fiber.parent?.fiber ?? undefined
  }
  return undefined
}

export class PluginDataError extends Error {}

/** 共享宿主：页面调后端时用业务服务替这个人签的令牌，其余用这次调用所在会话（根会话）的工具令牌 */
function callerToken() {
  const page = pageToken()
  if (page !== undefined) return page
  const caller = currentCaller()
  return caller === undefined ? undefined : getSession(caller.sessionId)?.toolAccess?.token
}

export default class PluginData extends Service {
  constructor(ctx, config = {}) {
    super(ctx, 'pluginData')
    this.baseUrl = (config.baseUrl ?? process.env.KNOWWORK_PLUGIN_DATA_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.fetch = config.fetch ?? globalThis.fetch
  }

  /** 发一次请求；this.ctx 在服务方法里是调用方插件的上下文 */
  async call(op, body) {
    const plugin = callerPackage(this.ctx)
    if (plugin === undefined) throw new PluginDataError('认不出是哪个插件在用插件数据（只有装进来的插件能用）')
    const token = tokenOf === undefined ? callerToken() : await tokenOf(plugin)
    if (token === undefined) throw new PluginDataError('认不出是谁的数据：插件数据只能在页面调用或对话里用')
    const response = await this.fetch(`${this.baseUrl}/${op}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...isUiCall() ? { 'x-knowwork-ui': '1' } : {},
      },
      body: JSON.stringify({ plugin, ...body }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      const detail = typeof payload.detail === 'string' ? payload.detail : `插件数据请求失败（${response.status}）`
      throw new PluginDataError(detail)
    }
    return payload
  }

  async get(key) {
    const { found, value } = await this.call('get', { key: String(key) })
    return found ? value : undefined
  }

  async set(key, value) {
    if (value === undefined) throw new PluginDataError('不能存 undefined，要删就用 delete')
    await this.call('set', { key: String(key), value })
  }

  async delete(key) {
    return (await this.call('delete', { key: String(key) })).deleted === true
  }

  /**
   * 清单里声明的一张数据表。返回的对象记着调用方（this 是带调用方上下文的服务），之后在它上面调也认得出是哪个插件。
   * @param {string} name
   */
  table(name) {
    const self = this
    const table = String(name)
    const one = id => ({ table, id: String(id) })
    return {
      /** 一条记录；没有或看不到是 undefined */
      get: async id => (await self.call('records/get', one(id))).record ?? undefined,
      /** 新建一条，交回带系统字段（_id、_owner、_created_at、_updated_at、_revision）的记录 */
      insert: async values => self.call('records/insert', { table, values }),
      /** 按字段改；options.revision 给了就是「没被别人改过才改」 */
      update: async (id, values, options = {}) => self.call('records/update', {
        ...one(id), values, ...options.revision === undefined ? {} : { revision: options.revision },
      }),
      delete: async id => (await self.call('records/delete', one(id))).deleted === true,
      /** 结构化查询：{ records, next } 或汇总的 { groups } */
      query: async (query = {}) => self.call('records/query', { table, query }),
      /** 一条记录的改动经过：[{ actor, op, changes, at }] */
      history: async id => (await self.call('records/history', one(id))).history,
    }
  }

  /** 在声明的数据表上跑只读 SQL（SQLite 方言，只装调用人看得到的行）：{ columns, rows, truncated } */
  async sql(statement, params = []) {
    return this.call('sql', { statement: String(statement), params })
  }

  /** 调用人和他对这个插件的档位：{ userId, tier }（use / edit / manage；用不了是 null） */
  async me() {
    return this.call('me', {})
  }

  /** 以 prefix 开头的全部 { key, value }，按键排序（一页页取完，最多一万条） */
  async list(prefix = '') {
    const entries = []
    let after
    do {
      const page = await this.call('list', { prefix: String(prefix), ...(after === undefined ? {} : { after }) })
      entries.push(...page.entries)
      after = page.next ?? undefined
    } while (after !== undefined && entries.length < MAX_LIST)
    return entries
  }
}
