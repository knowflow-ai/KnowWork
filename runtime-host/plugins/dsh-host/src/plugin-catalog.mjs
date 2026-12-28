/**
 * 预置插件目录：插件键 → 装进预设的官方插件条目（同 cordis 配置里的一行：name、可选的 id 与 config）。
 * 键与业务服务那份清单（server 的 plugins/catalog.py）是同一批；业务服务决定这段对话带哪几个键，这里只管怎么装。
 * 只放我们审过、锁了版本的官方插件：预设里的代码在共享宿主进程里跑，不是安全边界。
 * 条目要一起用的全局服务（例如目标的 dsh-goal）写在环境层的配置里（host-bundle/cordis.patch.yml），不在这里。
 */

/** @type {Readonly<Record<string, { rows: readonly object[], hostRows?: readonly string[], settings?: string }>>} hostRows：官方挂在宿主全局、跟着这个插件开关的行；settings：官方插件页上它那一项的编号（plugins.item） */
export const BUILTIN_PLUGINS = Object.freeze({
  // 长任务目标：官方的目标工具（get_goal、create_goal、update_goal）。照官方 standard 预设放在预设里；目标的服务
  // dsh-goal 和自动续跑 dsh-goal-round-driver 挂在环境层的全局（只有开了这个插件的会话建得出目标，续跑只管有目标的会话），
  // 每一轮开始前经 goal-gate.mjs 请业务服务核对。目标按会话存在会话日志里，不存宿主本机
  // 官方的 /goal 命令（dsh-command-goal）也放在预设里：开了这个插件的会话里用户才能敲 /goal 看、改、暂停、清除目标
  goal: {
    rows: [
      { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
      { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
    ],
  },
  // 联网搜索：官方的网页工具（web_search、web_fetch）。它们用的网页服务 dsh-web 和我们的提供方 web-access.mjs 挂在环境层的全局，
  // 去哪里搜、在哪里读由提供方定；没配搜索服务商等情况由业务服务在策略里收掉对应的工具。
  // 照官方 standard 预设的配置，改两处：一次搜索最多带 5 个查询（官方 10，按次计费，收一收）；读取放宽到 60 秒（官方默认 30，
  // 云端这段对话第一次用执行环境时要先起容器）
  'web-search': {
    rows: [
      {
        id: 'tool-web',
        name: '@deepseek-ai/dsh-tool-web',
        config: { fetch: true, searchTimeoutMs: 60_000, fetchTimeoutMs: 60_000, searchMaxQueries: 5 },
      },
    ],
  },
  // 电脑操作：官方 dsh-cua，只在用户自己的电脑上有（业务服务的目录写了只适用于本机，云端的合同里不会有这个键）。官方是宿主全局的
  // 一组行（dsh-web-app 的 cua.patch.yml），由 ui-cua 带着，不进预设；没有空间对这个人开着时，本机宿主把 ui-cua 整行停掉
  'computer-use': { rows: [], hostRows: ['ui-cua'], settings: 'ui-cua' },
  // 历史对话：工具由业务服务提供（历史在那边、按人分），宿主没有要装的，键留着是为了认得合同里的它
  'conversation-history': { rows: [] },
})

const KEY = /^[a-z][a-z0-9-]{0,47}$/
export const MAX_PLUGINS = 32

/** 合同里的 plugins：去重、排序后的键；格式不对抛错（message 给业务服务看） */
export function pluginKeysOf(raw) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > MAX_PLUGINS || !raw.every(key => typeof key === 'string' && KEY.test(key))) {
    throw new Error(`plugins 必须是不超过 ${MAX_PLUGINS} 个插件键的数组`)
  }
  return [...new Set(raw)].sort()
}

export const MAX_SETTINGS_BYTES = 4096 // 同业务服务 plugins/hooks.py 的上限：一个插件的设置只放小东西

/**
 * 合同里的 pluginSettings（插件键 → 这个插件按空间的设置，业务服务 plugins/hooks.py 登记的回调给的）：校验过、冻结的副本；
 * 不带就是没有。宿主插件按自己的键读（state.mjs 的 pluginSettingsOf，方案 tech-design-preset-plugins 4.4）
 */
export function pluginSettingsOf(raw) {
  if (raw === undefined) return Object.freeze({})
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!isObject(raw) || Object.keys(raw).length > MAX_PLUGINS) {
    throw new Error(`pluginSettings 必须是不超过 ${MAX_PLUGINS} 个插件键的对象`)
  }
  return Object.freeze(Object.fromEntries(Object.entries(raw).map(([key, value]) => {
    if (!KEY.test(key) || !isObject(value)) throw new Error('pluginSettings 的键要是插件键、值要是对象')
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_SETTINGS_BYTES) {
      throw new Error(`pluginSettings 里 ${key} 的设置超过 ${MAX_SETTINGS_BYTES} 字节`)
    }
    return [key, Object.freeze(structuredClone(value))]
  })))
}
