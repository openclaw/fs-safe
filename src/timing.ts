const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export function scheduleTimeout(callback: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout>;
  if (Number.isFinite(ms) && ms > MAX_TIMER_DELAY_MS) {
    const startedAt = performance.now();
    const tick = (): void => {
      const remaining = ms - (performance.now() - startedAt);
      if (remaining <= 0) callback();
      else timer = setTimeout(tick, Math.min(remaining, MAX_TIMER_DELAY_MS));
    };
    // Node clamps overflowing delays to 1 ms. Rearm bounded timers against a
    // monotonic clock so clock changes and event-loop stalls cannot shorten them.
    timer = setTimeout(tick, MAX_TIMER_DELAY_MS);
  } else {
    timer = setTimeout(callback, ms);
  }
  return () => clearTimeout(timer);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { scheduleTimeout(resolve, ms); });
}

export function sleepSync(ms: number): void {
  if (ms <= 0) {
    return;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  labelOrOptions: string | { label?: string; message?: string; createError?: () => Error } = {
    message: "timeout",
  },
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await promise;
  }
  const options =
    typeof labelOrOptions === "string" ? { label: labelOrOptions } : labelOrOptions;
  let createError: () => Error;
  try {
    createError = options.createError ??
      (() => new Error(options.message ?? `${options.label ?? "operation"} timed out after ${timeoutMs}ms`));
  } catch (error) {
    // Native promises can override their public then method.
    try {
      Promise.prototype.then.call(promise, () => undefined, () => undefined);
    } catch {
      // A promise-compatible object may require its own observer.
      void Promise.allSettled([promise]).catch(() => undefined);
    }
    throw error;
  }
  let cancelTimeout: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        cancelTimeout = scheduleTimeout(() => {
          try {
            reject(createError());
          } catch (error) {
            reject(error);
          }
        }, timeoutMs);
      }),
    ]);
  } finally {
    cancelTimeout?.();
  }
}
