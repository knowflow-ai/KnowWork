/**
 * 官方交付文件工具 present（@deepseek-ai/dsh-tool-present 0.2.3-alpha.4）原样挂上，只补一个声明：`environment: 'independent'`。
 *
 * 官方 present 在 alpha.4 还没声明执行环境（上游缺口：官方自己的组合选了远端主机也交付不了文件），没声明的工具在会话选了
 * 官方执行环境以后一律报 runs only in the local environment。它读文件用的是 ctx.fs，服务端宿主的 ctx.fs 本来就是会话容器
 * （remote-fs.mjs），和选没选执行环境无关，所以声明成 independent 语义上是对的。做法：照常调官方的 apply，只是交给它的
 * 上下文里 tools.register 会补上这个声明（cordis 的 extend 派生子上下文，不改官方代码）。上游补上声明后去掉这层。
 */
import * as official from '@deepseek-ai/dsh-tool-present'

export const name = 'knowwork-tool-present'
export const inject = official.inject
export const Config = official.Config

export function apply(ctx, config) {
  const tools = ctx.tools
  const declaring = new Proxy(tools, {
    get(target, property) {
      if (property === 'register') {
        return (definition, ...rest) => target.register({ ...definition, environment: definition.environment ?? 'independent' },
          ...rest)
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return official.apply(ctx.extend({ tools: declaring }), config)
}
