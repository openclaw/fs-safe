import { AsyncLocalStorage, createHook } from "node:async_hooks";
import fsSync from "node:fs";
import fs from "node:fs/promises";

// Keep the measured callback itself free of extra promise adapters.
export async function countAsyncResources(operation: () => unknown) {
  const scope = new AsyncLocalStorage<boolean>();
  let promises = 0, asyncFs = 0;
  const hook = createHook({ init(_id, type) {
    if (!scope.getStore()) return;
    if (type === "PROMISE") promises++;
    if (type === "FSREQPROMISE") asyncFs++;
  } });
  hook.enable();
  try {
    await scope.run(true, operation);
    return { promises, asyncFs };
  } finally {
    hook.disable();
    scope.disable();
  }
}

export function observeFsCalls(handlePrototype?: object) {
  const counts = new Map<string, number>();
  const restore: Array<() => void> = [];
  let counting = false;
  let nonthrowingTargetProbes = 0;

  function wrap(object: object, keys: string[], prefix: string) {
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor?.writable || typeof descriptor.value !== "function") continue;
      const original = descriptor.value;
      const name = prefix + key;
      Object.defineProperty(object, key, {
        ...descriptor,
        value: Object.assign(function (this: unknown, ...args: unknown[]) {
          if (counting) {
            counts.set(name, (counts.get(name) ?? 0) + 1);
            if (handlePrototype && name === "s.statSync" && (args[1] as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false) {
              nonthrowingTargetProbes++;
            }
          }
          const result = Reflect.apply(original, this, args);
          // Only handle budgets pay for the extra promise to observe the own close method.
          if (handlePrototype && name === "p.open") {
            return (result as Promise<object>).then(opened => {
              wrap(opened, ["close"], "h.");
              return opened;
            });
          }
          return result;
        }, original),
      });
      restore.push(() => Object.defineProperty(object, key, descriptor));
    }
  }

  function dispose() {
    counting = false;
    for (const undo of restore.reverse()) undo();
  }

  try {
    wrap(fs, Object.keys(fs), "p.");
    wrap(fsSync.realpathSync, ["native"], "s.realpathSync.");
    wrap(fsSync, Object.keys(fsSync).filter(key => key.endsWith("Sync") && !(handlePrototype && key === "writeSync")), "s.");
    if (handlePrototype) {
      wrap(fsSync, ["fstat"], "c.");
      wrap(handlePrototype, Object.getOwnPropertyNames(handlePrototype).filter(key => key !== "constructor" && key !== "fd"), "h.");
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    counts,
    get nonthrowingTargetProbes() { return nonthrowingTargetProbes; },
    start() { counts.clear(); nonthrowingTargetProbes = 0; counting = true; },
    stop() { counting = false; },
    [Symbol.dispose]: dispose,
  };
}
