import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireFileLock,
  acquireFileLockSync,
  type FileLockHandle,
  type FileLockSyncHandle,
} from "../src/file-lock.js";
import { configureFsSafeLocks } from "../src/lock-config.js";
import { createSidecarLockManager, type SidecarLockRetryOptions } from "../src/sidecar-lock.js";
import { useTempDirs } from "./helpers/vitest.js";
import { deferred } from "./helpers/deferred.js";

const { tempRoot } = useTempDirs();
const invalidThresholds = [-1, NaN, -Infinity];
const staleError = new RangeError("lock staleMs must be a finite non-negative number");
const intervalError = new RangeError(
  "lock compromiseCheckIntervalMs must be 0 or a finite number between 1 and 2147483647",
);

afterEach(() => {
  vi.restoreAllMocks();
  configureFsSafeLocks({
    retry: undefined, staleMs: undefined, staleRecovery: "fail-closed", timeoutMs: undefined,
  });
});

async function expectInvalid(
  mode: "async" | "sync",
  options: { staleMs: number } | { compromiseCheckIntervalMs: number; onCompromised?: () => void } | undefined,
  error: RangeError,
) {
  const parent = path.join(await tempRoot("fs-safe-lock-invalid-"), "missing");
  const targetPath = path.join(parent, "state.json");
  const payload = vi.fn(() => options && "compromiseCheckIntervalMs" in options
    ? { owner: "test" } : { createdAt: new Date().toISOString() });
  const interval = vi.spyOn(globalThis, "setInterval");
  const manager = mode === "async" && options
    ? createSidecarLockManager(targetPath) : undefined;
  let acquired: FileLockHandle | FileLockSyncHandle | undefined;
  try {
    if (mode === "async") {
      const acquisition = manager
        ? manager.acquire({ targetPath, staleMs: 30_000, ...options, payload })
        : acquireFileLock(targetPath, { managerKey: targetPath, payload });
      await expect(acquisition.then(lock => (acquired = lock))).rejects.toThrow(error);
    } else {
      expect(() => { acquired = acquireFileLockSync(targetPath, { ...options, payload }); }).toThrow(error);
    }
    expect(payload).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
    if (mode === "sync" || !manager) expect(fsSync.existsSync(parent)).toBe(false);
    else await expect(fs.stat(parent)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await acquired?.release();
    await manager?.drain();
  }
}

describe("file-lock stale threshold validation", () => {
  for (const mode of ["async", "sync"] as const) {
    it.each(invalidThresholds)(`rejects ${mode} staleMs %s before payload or filesystem mutation`,
      staleMs => expectInvalid(mode, { staleMs }, staleError));

    it.each(invalidThresholds)(`validates configured staleMs %s before ${mode} acquisition`, async staleMs => {
      configureFsSafeLocks({ staleMs });
      await expectInvalid(mode, undefined, staleError);
    });
  }

  it("does not let a negative threshold reclaim a live async lock", async () => {
    const base = await tempRoot("fs-safe-lock-live-reclaim-");
    const targetPath = path.join(base, "state.json");
    const holderManager = createSidecarLockManager(`stale-holder-${Date.now()}`);
    const contenderManager = createSidecarLockManager(`stale-contender-${Date.now()}`);
    const holder = await holderManager.acquire({
      targetPath,
      staleMs: 30_000,
      payload: () => ({ createdAt: new Date().toISOString(), owner: "holder" }),
    });
    let contender: FileLockHandle | undefined;

    try {
      const acquisition = contenderManager
        .acquire({
          targetPath,
          staleMs: -1,
          staleRecovery: "remove-if-unchanged",
          payload: () => ({ createdAt: new Date().toISOString(), owner: "contender" }),
          shouldRemoveStaleLock: () => true,
        })
        .then((handle) => (contender = handle));
      await expect(acquisition).rejects.toThrow(
        new RangeError("lock staleMs must be a finite non-negative number"),
      );
      await expect(holder.verifyStillHeld()).resolves.toBe(true);
    } finally {
      await contender?.release();
      await contenderManager.drain();
      await holder.release();
      await holderManager.drain();
    }
  });

  it("does not age-reclaim through an omitted low-level threshold", async () => {
    const base = await tempRoot("fs-safe-lock-omitted-stale-");
    const targetPath = path.join(base, "state.json");
    const holderManager = createSidecarLockManager(`omitted-stale-holder-${Date.now()}`);
    const contenderManager = createSidecarLockManager(`omitted-stale-contender-${Date.now()}`);
    const holder = await holderManager.acquire({
      targetPath,
      staleMs: 30_000,
      payload: () => ({ createdAt: new Date(0).toISOString() }),
    });
    const shouldRemoveStaleLock = vi.fn(() => true);

    const acquisition = contenderManager.acquire({
      targetPath: path.join(base, "state.json"),
      staleMs: undefined as unknown as number,
      timeoutMs: 0,
      retry: { retries: 0 },
      staleRecovery: "remove-if-unchanged",
      shouldRemoveStaleLock,
      payload: () => ({ createdAt: new Date().toISOString() }),
    });

    try {
      await expect(acquisition).rejects.toMatchObject({ code: "file_lock_timeout" });
      expect(shouldRemoveStaleLock).not.toHaveBeenCalled();
      await expect(holder.verifyStillHeld()).resolves.toBe(true);
    } finally {
      await contenderManager.drain();
      await holder.release();
      await holderManager.drain();
    }
  });

  it("allows positive infinity as a stale threshold", async () => {
    const base = await tempRoot("fs-safe-lock-infinite-stale-");
    const asyncLock = await acquireFileLock(path.join(base, "async.json"), {
      managerKey: `infinite-stale-${Date.now()}`,
      staleMs: Number.POSITIVE_INFINITY,
      payload: () => ({ createdAt: new Date().toISOString() }),
    });
    const syncLock = acquireFileLockSync(path.join(base, "sync.json"), {
      staleMs: Number.POSITIVE_INFINITY,
      payload: () => ({ createdAt: new Date().toISOString() }),
    });

    try {
      await expect(asyncLock.verifyStillHeld()).resolves.toBe(true);
      expect(syncLock.verifyStillHeld()).toBe(true);
    } finally {
      syncLock.release();
      await asyncLock.release();
    }
  });
});

describe("file-lock compromise interval validation", () => {
  for (const mode of ["async", "sync"] as const) {
    it.each([NaN, -Infinity, Infinity, -1, 0.5, 2 ** 31, Number.MAX_VALUE])(
      `rejects ${mode} interval %s before payload, filesystem mutation, or timer registration`,
      compromiseCheckIntervalMs => expectInvalid(mode, {
        compromiseCheckIntervalMs,
        onCompromised: compromiseCheckIntervalMs === Number.MAX_VALUE ? undefined : vi.fn(),
      }, intervalError),
    );
  }

  it("accepts disabled and maximum intervals without changing the timer delay", async () => {
    const base = await tempRoot("fs-safe-lock-interval-boundary-");
    const manager = createSidecarLockManager(`interval-boundary-${Date.now()}`);
    const fakeTimer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    const interval = vi.spyOn(globalThis, "setInterval").mockReturnValue(fakeTimer);
    const clear = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);

    const disabled = await manager.acquire({
      targetPath: path.join(base, "disabled.json"),
      staleMs: 30_000,
      compromiseCheckIntervalMs: 0,
      onCompromised: vi.fn(),
      payload: () => ({ owner: "disabled" }),
    });
    expect(interval).not.toHaveBeenCalled();
    await disabled.release();

    const maximum = await manager.acquire({
      targetPath: path.join(base, "maximum.json"),
      staleMs: 30_000,
      compromiseCheckIntervalMs: 2 ** 31 - 1,
      onCompromised: vi.fn(),
      payload: () => ({ owner: "maximum" }),
    });
    expect(interval).toHaveBeenCalledTimes(1);
    expect(interval.mock.calls[0]?.[1]).toBe(2 ** 31 - 1);
    expect(fakeTimer.unref).toHaveBeenCalledTimes(1);
    await maximum.release();
    expect(clear).toHaveBeenCalledWith(fakeTimer);
    await manager.drain();
  });

  it("validates a reentrant acquisition before incrementing its held reference", async () => {
    const base = await tempRoot("fs-safe-lock-interval-reentrant-");
    const targetPath = path.join(base, "state.json");
    const lockPath = `${targetPath}.lock`;
    const manager = createSidecarLockManager(`interval-reentrant-${Date.now()}`);
    const held = await manager.acquire({
      targetPath,
      staleMs: 30_000,
      reentrantOwner: "owner",
      payload: () => ({ owner: "first" }),
    });

    await expect(manager.acquire({
      targetPath,
      staleMs: 30_000,
      reentrantOwner: "owner",
      compromiseCheckIntervalMs: Number.POSITIVE_INFINITY,
      payload: () => ({ owner: "second" }),
    })).rejects.toThrow(intervalError);

    await held.release();
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await manager.drain();
  });

  it("never overlaps asynchronous compromise checks", async () => {
    const base = await tempRoot("fs-safe-lock-interval-overlap-");
    const manager = createSidecarLockManager(`interval-overlap-${Date.now()}`);
    const fakeTimer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    let tick: (() => void) | undefined;
    vi.spyOn(globalThis, "setInterval").mockImplementation((callback, _delay, ...args) => {
      tick = () => callback(...args);
      return fakeTimer;
    });
    const clear = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
    const held = await manager.acquire({
      targetPath: path.join(base, "state.json"),
      staleMs: 30_000,
      compromiseCheckIntervalMs: 1,
      onCompromised: vi.fn(),
      payload: () => ({ owner: "overlap" }),
    });
    const checkGate = deferred();
    let activeChecks = 0;
    let checkCalls = 0;
    let maxConcurrentChecks = 0;
    held.verifyStillHeld = vi.fn(async () => {
      checkCalls++;
      activeChecks++;
      maxConcurrentChecks = Math.max(maxConcurrentChecks, activeChecks);
      await checkGate.promise;
      activeChecks--;
      return true;
    });

    tick?.();
    tick?.();
    tick?.();
    await vi.waitFor(() => {
      expect(checkCalls).toBe(1);
    });
    expect(maxConcurrentChecks).toBe(1);

    checkGate.resolve();
    await vi.waitFor(() => {
      tick?.();
      expect(checkCalls).toBe(2);
    });
    expect(maxConcurrentChecks).toBe(1);

    await vi.waitFor(() => {
      expect(activeChecks).toBe(0);
    });
    await held.release();
    expect(clear).toHaveBeenCalledWith(fakeTimer);
    await manager.drain();
  });
});

const invalidRetries: Array<{ label: string; retry: SidecarLockRetryOptions }> = [
  { label: "negative retries", retry: { retries: -1 } },
  { label: "fractional retries", retry: { retries: 1.5 } },
  { label: "infinite retries", retry: { retries: Infinity } },
  { label: "negative factor", retry: { factor: -1 } },
  { label: "NaN factor", retry: { factor: Number.NaN } },
  { label: "infinite factor", retry: { factor: Infinity } },
  { label: "negative minimum", retry: { minTimeout: -1 } },
  { label: "NaN minimum", retry: { minTimeout: Number.NaN } },
  { label: "infinite minimum", retry: { minTimeout: Infinity } },
  { label: "negative maximum", retry: { maxTimeout: -1 } },
  { label: "NaN maximum", retry: { maxTimeout: Number.NaN } },
  { label: "infinite maximum", retry: { maxTimeout: Infinity } },
  { label: "inverted range", retry: { minTimeout: 2, maxTimeout: 1 } },
];

describe("file-lock retry validation", () => {
  async function rejectBoth(options: { retry?: SidecarLockRetryOptions; timeoutMs?: number }) {
    const directory = await tempRoot("fs-safe-lock-retry-invalid-");
    const asyncTarget = path.join(directory, "async.json");
    const syncTarget = path.join(directory, "sync.json");
    const asyncPayload = vi.fn(async () => ({}));
    const syncPayload = vi.fn(() => ({}));
    await expect(acquireFileLock(asyncTarget, { ...options, payload: asyncPayload })).rejects.toThrow(RangeError);
    expect(() => acquireFileLockSync(syncTarget, { ...options, payload: syncPayload })).toThrow(RangeError);
    expect(asyncPayload).not.toHaveBeenCalled();
    expect(syncPayload).not.toHaveBeenCalled();
    await expect(fs.access(`${asyncTarget}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(`${syncTarget}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  }

  it.each(invalidRetries)("rejects $label before async or sync acquisition", ({ retry }) => rejectBoth({ retry }));
  it.each(invalidThresholds)("rejects invalid timeout %s before acquisition", timeoutMs => rejectBoth({ timeoutMs }));
});
