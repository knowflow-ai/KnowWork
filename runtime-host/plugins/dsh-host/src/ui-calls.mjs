/**
 * 界面发起的插件操作的标记：页面直接调插件的后端时设上（plugin-backend.mjs），插件数据服务据此告诉业务服务（plugin-data.mjs），
 * 数据表里只许界面做的那几步（uiOnly）认它。模型经工具调到同一个后端方法时没有这个标记。
 */

import { AsyncLocalStorage } from 'node:async_hooks'

const store = new AsyncLocalStorage()

/** 在「界面发起」的标记下跑 fn，带上业务服务替这个人签的插件数据令牌（plugin-backend.mjs） */
export function asUiCall(fn, token) {
  return store.run({ token }, fn)
}

/** 当前执行是不是界面发起的 */
export function isUiCall() {
  return store.getStore() !== undefined
}

/** 页面调后端带来的插件数据令牌；不是这种调用是 undefined */
export function pageToken() {
  return store.getStore()?.token
}
