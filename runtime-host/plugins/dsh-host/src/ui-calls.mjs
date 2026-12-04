/**
 * 界面发起的插件操作的标记：plugin-tools.mjs 执行界面送来的调用时设上，plugin-app-only.mjs 的守卫据此放行只给界面的操作，
 * 模型发起的同名调用（含 PTC 里的嵌套调用）一律挡下。官方执行器在同一条异步链里跑守卫，所以用 AsyncLocalStorage。
 */

import { AsyncLocalStorage } from 'node:async_hooks'

const store = new AsyncLocalStorage()

/** 在「界面发起」的标记下跑 fn */
export function asUiCall(fn) {
  return store.run(true, fn)
}

/** 当前执行是不是界面发起的 */
export function isUiCall() {
  return store.getStore() === true
}
