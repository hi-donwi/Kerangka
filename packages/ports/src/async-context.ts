/**
 * Async-local context without a static Node import. Node provides AsyncLocalStorage through
 * `process.getBuiltinModule`; other runtimes use a stack that fits one connection at a time.
 * License: Apache-2.0
 */

export interface AsyncContext<T> {
  readonly native: boolean;
  run<R>(value: T, fn: () => R): R;
  getStore(): T | undefined;
}

interface AsyncStorageLike<T> {
  run<R>(value: T, fn: () => R): R;
  getStore(): T | undefined;
}

interface AsyncHooksModule {
  AsyncLocalStorage?: new <T>() => AsyncStorageLike<T>;
}

interface NodeProcessLike {
  getBuiltinModule?(id: string): unknown;
}

function nativeAsyncHooks(): AsyncHooksModule | undefined {
  const processRef = (globalThis as { process?: NodeProcessLike }).process;
  if (typeof processRef?.getBuiltinModule !== "function") return undefined;
  try {
    return processRef.getBuiltinModule("node:async_hooks") as AsyncHooksModule | undefined;
  } catch {
    return undefined;
  }
}

/** Creates a context store. A runtime without AsyncLocalStorage runs work on one connection in order. */
export function createAsyncContext<T>(): AsyncContext<T> {
  const Native = nativeAsyncHooks()?.AsyncLocalStorage;
  if (Native) {
    const storage = new Native<T>();
    return {
      native: true,
      run: (value, fn) => storage.run(value, fn),
      getStore: () => storage.getStore(),
    };
  }
  let current: T | undefined;
  return {
    native: false,
    run<R>(value: T, fn: () => R): R {
      const previous = current;
      current = value;
      let result: R;
      try {
        result = fn();
      } catch (err) {
        current = previous;
        throw err;
      }
      const thenable = result as unknown as PromiseLike<unknown> | null;
      if (thenable !== null && typeof thenable === "object" && typeof thenable.then === "function") {
        return Promise.resolve(result).then(
          (settled) => {
            current = previous;
            return settled;
          },
          (err: unknown) => {
            current = previous;
            throw err;
          }
        ) as R;
      }
      current = previous;
      return result;
    },
    getStore: () => current,
  };
}
