export type Listener<T> = (value: T) => void

export interface Store<T> {
  get(): T
  set(next: T | ((previous: T) => T)): void
  subscribe(listener: Listener<T>): () => void
}

export function createStore<T>(initial: T): Store<T> {
  let value = initial
  const listeners = new Set<Listener<T>>()

  return {
    get: () => value,

    set(next) {
      const resolved = typeof next === 'function'
        ? (next as (previous: T) => T)(value)
        : next

      if (Object.is(resolved, value)) {
        return
      }
      value = resolved

      for (const listener of [...listeners]) {
        listener(value)
      }
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
