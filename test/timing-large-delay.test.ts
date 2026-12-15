import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withExtractionDeadline } from "../src/archive-deadline.js";
import { readSecureFile } from "../src/secure-file.js";
import { sleep, withTimeout } from "../src/timing.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const MAX_DELAY = 2 ** 31 - 1;
const { tempRoot } = useRealTempDirs();
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fakeTimers(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
}

it.each(["ordinary", "throwing then", "custom then"] as const)(
  "observes late work rejection after timeout setup fails for %s work",
  async kind => {
    fakeTimers();
    let rejectWork!: (error: Error) => void;
    const running = new Promise<void>((_, reject) => { rejectWork = reject; });
    const configuration = new Error("factory unavailable");
    const observer = new Error("observer setup failed");
    const operation = new Error("operation failed");
    let work = running;
    if (kind === "throwing then") {
      Object.defineProperty(work, "then", { get() { throw observer; } });
    } else if (kind === "custom then") {
      work = {
        then: running.then.bind(running),
        catch: running.catch.bind(running),
        finally: running.finally.bind(running),
        [Symbol.toStringTag]: "Promise",
      };
    }
    const unexpected: unknown[] = [];
    const capture = (reason: unknown) => {
      if (reason === operation || reason === observer) unexpected.push(reason);
    };
    process.on("unhandledRejection", capture);
    try {
      await expect(withTimeout(work, 20, { get createError(): () => Error { throw configuration; } }))
        .rejects.toBe(configuration);
      rejectWork(operation);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(unexpected).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", capture);
    }
  },
);

it("discards a fulfilled value without inspecting it again after timeout setup fails", async () => {
  const value = {};
  const work = Promise.resolve(value);
  const inspect = vi.fn(() => { throw new Error("fulfilled value inspected again"); });
  Object.defineProperty(value, "then", { get: inspect });
  const configuration = new Error("factory unavailable");
  await expect(withTimeout(work, 20, { get createError(): () => Error { throw configuration; } }))
    .rejects.toBe(configuration);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(inspect).not.toHaveBeenCalled();
});

it("waits through multiple timer intervals before expiring", async () => {
  fakeTimers();
  const error = new Error("deadline reached");
  const createError = vi.fn(() => error);
  const result = withTimeout(new Promise(() => {}), MAX_DELAY * 2 + 25, { createError });
  const rejected = expect(result).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(MAX_DELAY * 2);
  expect(createError).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(24);
  expect(createError).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(createError).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("clears the rearmed timer when the wrapped operation settles", async () => {
  fakeTimers();
  let finish!: (value: string) => void;
  const result = withTimeout(new Promise<string>((resolve) => { finish = resolve; }), MAX_DELAY + 50);
  await vi.advanceTimersByTimeAsync(MAX_DELAY);
  expect(vi.getTimerCount()).toBe(1);
  finish("done");
  await expect(result).resolves.toBe("done");
  expect(vi.getTimerCount()).toBe(0);
});

it("honors a large sleep used by asynchronous retries", async () => {
  fakeTimers();
  const finished = vi.fn();
  const sleeping = sleep(MAX_DELAY + 2).then(finished);
  await vi.advanceTimersByTimeAsync(MAX_DELAY + 1);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await sleeping;
  expect(finished).toHaveBeenCalledTimes(1);
});

it("aborts an extraction only when its full large deadline elapses", async () => {
  fakeTimers();
  let signal!: AbortSignal;
  const result = withExtractionDeadline(MAX_DELAY + 20, "archive", async (deadline) => {
    signal = deadline.signal;
    return await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  });
  const rejected = expect(result).rejects.toThrow(`archive timed out after ${MAX_DELAY + 20}ms`);
  await vi.advanceTimersByTimeAsync(MAX_DELAY + 19);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("clears a large extraction timer on successful completion", async () => {
  fakeTimers();
  await expect(withExtractionDeadline(Number.MAX_VALUE, "archive", async () => "done"))
    .resolves.toBe("done");
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a secure read open through an oversized timeout", async () => {
  const dir = await tempRoot("fs-safe-large-read-timeout-");
  const filePath = path.join(dir, "secret");
  await fs.writeFile(filePath, "secret bytes", { mode: 0o600 });
  const handle = await fs.open(filePath, "r");
  let finish!: () => void;
  let reading!: () => void;
  const entered = new Promise<void>((resolve) => { reading = resolve; });
  const released = new Promise<void>((resolve) => { finish = resolve; });
  vi.spyOn(fs, "open").mockResolvedValue(handle);
  const read = handle.read.bind(handle);
  vi.spyOn(handle, "read").mockImplementation(async (...args) => {
    reading();
    await released;
    return await read(...args);
  });
  const close = vi.spyOn(handle, "close");
  fakeTimers();
  const result = readSecureFile({ filePath, permissions: { allowInsecure: true }, io: { timeoutMs: MAX_DELAY + 20 } });
  // Attach rejection handling before ticking even against the broken implementation.
  const success = expect(result).resolves.toMatchObject({ buffer: Buffer.from("secret bytes") });
  try {
    await entered;
    await vi.advanceTimersByTimeAsync(MAX_DELAY + 19);
    expect(close).not.toHaveBeenCalled();
    finish();
    await success;
    expect(close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    finish();
    await result.catch(() => undefined);
    await handle.close().catch(() => undefined);
  }
});
