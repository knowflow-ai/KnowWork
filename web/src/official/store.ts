/**
 * 把官方 store（@deepseek-ai/dsh-client-store 的 defineStore 句柄）接到 React：官方这一步在 dsh-client-ui-renderer 里，
 * 那个包连着官方插槽运行时，不引。官方组件要的是 { useStore(selector), actions } 这一对。
 */
import { useSyncExternalStore } from 'react';

interface StoreInstance<T, A> {
  readonly actions: A;
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

export interface BoundStore<T, A> {
  readonly useStore: <R>(selector: (state: T) => R) => R;
  readonly actions: A;
  readonly getSnapshot: () => T;
  readonly subscribe: (listener: () => void) => () => void;
}

/** 官方 store 句柄建一份实例（scopeKey 同官方：同一句柄按它分实例，例如每段会话一份）。 */
export function bindStore<T, A>(
  handle: { create(scopeKey?: string): StoreInstance<T, A> },
  scopeKey?: string,
): BoundStore<T, A> {
  const instance = handle.create(scopeKey);
  const getSnapshot = () => instance.getSnapshot();
  const subscribe = (listener: () => void) => instance.subscribe(listener);
  function useStore<R>(selector: (state: T) => R): R {
    return useSyncExternalStore(subscribe, () => selector(getSnapshot()));
  }
  return { useStore, actions: instance.actions, getSnapshot, subscribe };
}

/**
 * 官方组件的「宿主可观察值」钩子（PropsHooks：每个 HostObservable<T> 变成 useXxx(selector)）由我们这边的值给：
 * 值在父组件渲染时就有（React Query、zustand），钩子只是按 selector 取一段。
 */
export function valueHook<T>(value: T): <R>(selector: (value: T) => R) => R {
  return (selector) => selector(value);
}
