import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pauseSidecarSnapshotOpen } from "./helpers/sidecar-snapshot.js";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import { createFileLockManager, withFileLock } from "../src/file-lock.js";
import { createSuppressedError } from "../src/suppressed-error.js";
import { deferred } from "./helpers/deferred.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { realpathSync } from "../src/realpath.js";
import { root } from "../src/root.js";
import { createSidecarLockManager, withSidecarLock } from "../src/sidecar-lock.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";

const { tempRoot } = useTempDirs();

afterEach(() => {
  configureFsSafeNative({ mode: "auto" });
  __setFsSafeTestHooksForTest(undefined);
  vi.restoreAllMocks();
});

async function rawLock() {
  const directory = await tempRoot("fs-safe-sidecar-failure-");
  const targetPath = path.join(directory, "state.json");
  const manager = createSidecarLockManager(directory);
  return { directory, targetPath, lockPath: `${targetPath}.lock`, manager };
}

async function rootedLock() {
  const directory = await tempRoot("fs-safe-sidecar-root-failure-");
  const lockDirectory = path.join(directory, "locks");
  await fs.mkdir(lockDirectory);
  const lockRoot = await root(lockDirectory);
  const targetPath = path.join(directory, "state.json");
  const lockPath = path.join(lockDirectory, "state.lock");
  return { targetPath, lockPath, lockRoot };
}

const ownerPayload = async () => ({ owner: "one" });

describe("asynchronous sidecar lock acquisition failures", () => {
  itPosix.each([false, true])(
    "acquires after the owner unlinks a Root snapshot (after identity check: %s)",
    async (afterIdentityCheck) => {
      const capability = await root(await tempRoot("fs-safe-sidecar-root-contention-"));
      const targetPath = path.join(capability.rootReal, "state.json");
      const lockPath = path.join(capability.rootReal, "owner.json");
      const ownerManager = createSidecarLockManager(`root-owner-${targetPath}`);
      const waiterManager = createSidecarLockManager(`root-waiter-${targetPath}`);
      const options = { targetPath, lockPath, lockRoot: capability };
      const owner = await ownerManager.acquire({
        ...options,
        payload: () => ({ owner: "original" }),
      });
      const ownerRaw = await capability.readText("owner.json");
      const payload = { owner: "waiter", createdAt: "2999-01-01T00:00:00.000Z" };
      const create = vi.spyOn(capability, "create");
      const reading = Promise.withResolvers<ReturnType<typeof pauseSidecarSnapshotOpen>>();
      const rootOpen = capability.open.bind(capability);
      // Arm only for the snapshot, after create's own existing-file checks.
      const open = vi.spyOn(capability, "open").mockImplementationOnce((...args) => {
        reading.resolve(pauseSidecarSnapshotOpen(lockPath, afterIdentityCheck));
        return rootOpen(...args);
      });
      const acquiring = waiterManager.acquire({
        ...options,
        payload: () => payload,
        retry: { retries: 3, minTimeout: 1, maxTimeout: 1 },
      });
      const acquired = expect(acquiring).resolves.toMatchObject({ lockPath });
      const gate = await reading.promise;
      const opened = await gate.opened;
      try {
        __setFsSafeTestHooksForTest();
        await owner.release();
        await expect(capability.stat("owner.json")).rejects.toMatchObject({ code: "not-found" });
      } finally {
        gate.resume();
      }
      try {
        await acquired;
        const waiter = await acquiring;
        const raw = await capability.readText("owner.json");
        expect(JSON.parse(raw)).toEqual(payload);
        expect(raw).not.toBe(ownerRaw);
        expect(create.mock.calls.at(-1)?.[1]).toBe(raw);
        if (afterIdentityCheck) {
          await expect(open.mock.results[0]?.value).rejects.toMatchObject({ code: "not-found" });
        }
        expect(opened.fd).toBe(-1);
        await expect(waiter.verifyStillHeld()).resolves.toBe(true);
        await waiter.release();
        await expect(capability.stat("owner.json")).rejects.toMatchObject({ code: "not-found" });
        expect(ownerManager.heldEntries()).toEqual([]);
        expect(waiterManager.heldEntries()).toEqual([]);
      } finally {
        await ownerManager.drain();
        await waiterManager.drain();
      }
    },
  );

  async function failedWrite(replace = false) {
    configureFsSafeNative({ mode: "off" });
    const { targetPath, lockPath, manager } = await rawLock();
    const realOpen = fs.open.bind(fs);
    const failure = Object.assign(new Error("lock write failed"), { code: "EIO" });
    let stagePath = "";
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      stagePath = String(args[0]);
      const handle = await realOpen(...args);
      const write = vi.spyOn(handle, "writeFile");
      if (replace) {
        write.mockImplementationOnce(async () => {
          await fs.rename(stagePath, `${lockPath}.displaced`);
          await fs.writeFile(lockPath, "replacement");
          throw failure;
        });
      } else write.mockRejectedValueOnce(failure);
      return handle;
    });
    const acquire = () => manager.acquire({ targetPath, payload: ownerPayload });
    return { acquire, lockPath, manager, failure, get stagePath() { return stagePath; } };
  }

  it("removes a partially-written lock when payload persistence fails", async () => {
    const { acquire, failure, lockPath, manager } = await failedWrite();
    await expect(acquire()).rejects.toBe(failure);
    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.heldEntries()).toEqual([]);
  });

  it("preserves acquisition and cleanup failures when partial-lock removal fails", async () => {
    const write = await failedWrite();
    const cleanupError = Object.assign(new Error("lock cleanup failed"), { code: "EACCES" });
    const rm = vi.spyOn(fsSync, "unlinkSync").mockImplementation(() => { throw cleanupError; });
    await expect(write.acquire()).rejects.toMatchObject({
      name: "SuppressedError", error: cleanupError, suppressed: write.failure,
    });
    expect((await fs.lstat(write.stagePath)).isFile()).toBe(true);
    await expect(fs.lstat(write.lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(write.manager.heldEntries()).toEqual([]);
    rm.mockRestore();
    await fs.rm(write.stagePath, { force: true });
  });

  it("preserves a replacement lock when payload persistence fails", async () => {
    const { acquire, failure, lockPath, manager } = await failedWrite(true);
    await expect(acquire()).rejects.toBe(failure);
    await expect(fs.readFile(lockPath, "utf8")).resolves.toBe("replacement");
    expect(manager.heldEntries()).toEqual([]);
  });

  it("falls back to a resolved target when parent realpath lookup fails", async () => {
    configureFsSafeNative({ mode: "off" });
    const { targetPath, manager } = await rawLock();
    vi.spyOn(realpathSync, "native").mockImplementationOnce(() => {
      throw Object.assign(new Error("unavailable"), { code: "EIO" });
    });
    const lock = await manager.acquire({ targetPath, payload: ownerPayload });
    expect(lock.normalizedTargetPath).toBe(path.resolve(targetPath));
    await lock.release();
  });

  it("maps a lockRoot create collision to contention without weakening confinement", async () => {
    const options = await rootedLock();
    const firstManager = createSidecarLockManager(`first:${options.targetPath}`);
    const secondManager = createSidecarLockManager(`second:${options.targetPath}`);
    const first = await firstManager.acquire({
      ...options, payload: async () => ({ createdAt: new Date().toISOString(), owner: "first" }),
    });
    await expect(secondManager.acquire({
      ...options, timeoutMs: 0, retry: { retries: 0 }, payload: async () => ({ owner: "second" }),
    })).rejects.toMatchObject({ code: "file_lock_timeout" });
    await first.release();
  });

  it("removes a lockRoot sidecar if opening the created lock fails", async () => {
    const options = await rootedLock();
    const failure = Object.assign(new Error("lock open failed"), { code: "EIO" });
    vi.spyOn(options.lockRoot, "open").mockRejectedValueOnce(failure);
    const manager = createSidecarLockManager(options.targetPath);
    await expect(manager.acquire({ ...options, payload: ownerPayload })).rejects.toBe(failure);
    await expect(fs.access(options.lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.heldEntries()).toEqual([]);
  });

  it("preserves a replacement lockRoot sidecar if opening the created lock fails", async () => {
    const options = await rootedLock();
    const { lockPath, lockRoot } = options;
    const failure = Object.assign(new Error("lock open failed"), { code: "EIO" });
    vi.spyOn(lockRoot, "open").mockImplementationOnce(async () => {
      await fs.rename(lockPath, path.join(path.dirname(lockPath), "state.displaced"));
      await fs.writeFile(lockPath, "replacement");
      throw failure;
    });
    const manager = createSidecarLockManager(options.targetPath);
    await expect(manager.acquire({ ...options, payload: ownerPayload })).rejects.toBe(failure);
    await expect(fs.readFile(lockPath, "utf8")).resolves.toBe("replacement");
    expect(manager.heldEntries()).toEqual([]);
  });

  it("retains both failures when reopening and removing a fallback Root sidecar fail", async () => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-sidecar-root-open-cleanup-failure-");
    const lockRoot = await root(directory);
    const targetPath = path.join(directory, "state.json");
    const lockPath = path.join(directory, "state.lock");
    const reopenError = Object.assign(new Error("lock open failed"), { code: "EIO" });
    const cleanupError = Object.assign(new Error("lock cleanup failed"), { code: "EACCES" });
    vi.spyOn(lockRoot, "open").mockRejectedValueOnce(reopenError);
    vi.spyOn(lockRoot, "remove").mockRejectedValueOnce(cleanupError);
    const manager = createSidecarLockManager(`root-open-cleanup-failure-${directory}`);

    const error = await manager.acquire({ targetPath, lockPath, lockRoot, payload: ownerPayload })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ name: "SuppressedError" });
    expect((error as SuppressedError).error).toBe(cleanupError);
    expect((error as SuppressedError).suppressed).toBe(reopenError);
    expect(JSON.parse(await fs.readFile(lockPath, "utf8"))).toEqual({ owner: "one" });
    expect(manager.heldEntries()).toEqual([]);
  });

  it("releases a newly-created lock if reclaim-guard cleanup cannot complete", async () => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-sidecar-guard-release-failure-");
    const targetPath = path.join(await fs.realpath(directory), "state.json");
    const lockPath = `${targetPath}.lock`;
    const guardPath = `${lockPath}.reclaim`;
    await fs.writeFile(lockPath, JSON.stringify({ createdAt: "2000-01-01T00:00:00.000Z" }));
    const realRmdir = fs.rmdir.bind(fs);
    vi.spyOn(fs, "rmdir").mockImplementation(async (pathname, options) => {
      if (String(pathname) === guardPath) {
        throw Object.assign(new Error("guard cleanup denied"), { code: "EACCES" });
      }
      return await realRmdir(pathname, options);
    });

    const manager = createSidecarLockManager(directory);
    await expect(manager.acquire({
      targetPath,
      staleMs: 1,
      staleRecovery: "remove-if-unchanged",
      payload: async () => ({ createdAt: new Date().toISOString() }),
      shouldReclaim: async () => true,
      shouldRemoveStaleLock: async () => true,
    })).rejects.toMatchObject({ code: "EACCES" });
    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.stat(guardPath)).isDirectory()).toBe(true);
    expect(manager.heldEntries()).toEqual([]);
  });

  it("releases withSidecarLock after callback failure and exposes force-release entries", async () => {
    configureFsSafeNative({ mode: "off" });
    const { targetPath, manager } = await rawLock();
    await expect(withSidecarLock(
      targetPath,
      { managerKey: `with-lock-${Date.now()}-${Math.random()}`, payload: async () => ({}) },
      async () => { throw new Error("callback failed"); },
    )).rejects.toThrow("callback failed");
    await expect(fs.access(`${targetPath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });

    await manager.acquire({ targetPath, metadata: { purpose: "test" }, payload: async () => ({}) });
    const [entry] = manager.heldEntries();
    expect(entry?.metadata).toEqual({ purpose: "test" });
    await entry?.forceRelease();
    expect(manager.heldEntries()).toEqual([]);
    await manager.drain();
    manager.reset();
  });

  it("clears a compromise timer when its lock is released normally", async () => {
    configureFsSafeNative({ mode: "off" });
    const { targetPath, manager } = await rawLock();
    const compromised = vi.fn();
    const lock = await manager.acquire({
      targetPath, payload: async () => ({}), compromiseCheckIntervalMs: 60_000, onCompromised: compromised,
    });
    await lock.release();
    expect(compromised).not.toHaveBeenCalled();
  });

  it("treats a rejected compromise check as a lost lock instead of an unhandled rejection", async () => {
    configureFsSafeNative({ mode: "off" });
    const { targetPath, manager } = await rawLock();
    const compromised = vi.fn();
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const lock = await manager.acquire({
        targetPath, payload: async () => ({}), compromiseCheckIntervalMs: 10, onCompromised: compromised,
      });
      const failure = Object.assign(new Error("lock snapshot failed"), { code: "EIO" });
      __setFsSafeTestHooksForTest({ beforeSidecarLockSnapshotOpen: async () => { throw failure; } });
      await vi.waitFor(() => expect(compromised).toHaveBeenCalledTimes(1));
      expect(compromised).toHaveBeenCalledWith({
        lockPath: lock.lockPath,
        normalizedTargetPath: lock.normalizedTargetPath,
      });
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(compromised).toHaveBeenCalledTimes(1);
      expect(rejections).toEqual([]);
      __setFsSafeTestHooksForTest(undefined);
      await lock.release();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reset fails closed across malformed held-lock snapshots and reclaim guards", async () => {
    configureFsSafeNative({ mode: "off" });
    const { directory: managerKey, targetPath, manager } = await rawLock();
    const lock = await manager.acquire({ targetPath, payload: async () => ({ owner: "reset" }) });
    await fs.writeFile(lock.lockPath, "replacement-with-a-different-size");

    const states = Reflect.get(globalThis, Symbol.for("fsSafe.sidecarLockManagers")) as Map<
      string,
      { reclaimGuards: Set<string> }
    >;
    const guardPath = `${lock.lockPath}.manual-reclaim`;
    await fs.mkdir(guardPath);
    states.get(managerKey)?.reclaimGuards.add(guardPath);
    manager.reset();

    await expect(fs.readFile(lock.lockPath, "utf8")).resolves.toBe("replacement-with-a-different-size");
    await expect(fs.access(guardPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.heldEntries()).toEqual([]);
  });
});

describe("asynchronous sidecar lock release failures", () => {
  it("creates a portable SuppressedError shape when the runtime has no constructor", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "SuppressedError");
    expect(Reflect.deleteProperty(globalThis, "SuppressedError")).toBe(true);
    try {
      const primary = new Error("primary");
      const suppressed = new Error("suppressed");
      expect(createSuppressedError(primary, suppressed, "combined")).toMatchObject({
        name: "SuppressedError", message: "combined", error: primary, suppressed,
      });
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "SuppressedError", descriptor);
    }
  });

  it("rejects when raw sidecar deletion fails", async () => {
    const { targetPath, manager } = await rawLock();
    const lock = await manager.acquire({ targetPath, payload: async () => ({}) });
    const failure = Object.assign(new Error("release deletion failed"), { code: "EIO" });
    const realRm = fs.rm.bind(fs);
    let failures = 1;
    vi.spyOn(fs, "rm").mockImplementation(async (target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(lock.lockPath) && failures-- > 0) {
        throw failure;
      }
      return await realRm(target, ...args);
    });

    await expect(lock.release()).rejects.toBe(failure);
    expect((await fs.lstat(lock.lockPath)).isFile()).toBe(true);
    expect(manager.heldEntries()).toHaveLength(1);

    await expect(lock.release()).resolves.toBeUndefined();
    await expect(fs.access(lock.lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.heldEntries()).toEqual([]);
  });

  it("rejects when fallback Root-backed sidecar deletion fails", async () => {
    configureFsSafeNative({ mode: "off" });
    const { directory, targetPath, manager } = await rawLock();
    const capability = await root(directory);
    const lock = await manager.acquire({ targetPath, lockRoot: capability, payload: async () => ({}) });
    const failure = Object.assign(new Error("root release failed"), { code: "EIO" });
    const remove = vi.spyOn(capability, "remove").mockRejectedValueOnce(failure);

    await expect(lock.release()).rejects.toBe(failure);
    expect((await fs.lstat(lock.lockPath)).isFile()).toBe(true);
    expect(manager.heldEntries()).toHaveLength(1);

    await manager.drain();
    await expect(fs.access(lock.lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.heldEntries()).toEqual([]);
    remove.mockRestore();
  });

  it("does not release a reentrant acquisition when retrying failed cleanup", async () => {
    const { targetPath, manager } = await rawLock();
    const options = { targetPath, reentrantOwner: "owner", payload: async () => ({}) };
    const first = await manager.acquire(options);
    const second = await manager.acquire(options);
    await first.release();

    const failure = Object.assign(new Error("release deletion failed"), { code: "EIO" });
    const realRm = fs.rm.bind(fs);
    const rm = vi.spyOn(fs, "rm").mockImplementationOnce(async (target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(second.lockPath)) throw failure;
      return await realRm(target, ...args);
    });
    await expect(second.release()).rejects.toBe(failure);

    const third = await manager.acquire(options);
    await second.release();
    expect((await fs.lstat(third.lockPath)).isFile()).toBe(true);
    expect(manager.heldEntries()).toHaveLength(1);

    rm.mockRestore();
    await third.release();
    await expect(fs.access(third.lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.heldEntries()).toEqual([]);
  });

  it("does not admit a reentrant acquisition while final cleanup is in flight", async () => {
    const { targetPath, manager } = await rawLock();
    const otherManager = createSidecarLockManager(`other:${targetPath}`);
    const options = { targetPath, reentrantOwner: "owner", payload: async () => ({}) };
    const first = await manager.acquire(options);
    const realRm = fs.rm.bind(fs);
    const cleanupStarted = deferred();
    const finishCleanup = deferred();
    const rm = vi.spyOn(fs, "rm").mockImplementation(async (target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(first.lockPath)) {
        cleanupStarted.resolve();
        await finishCleanup.promise;
      }
      return await realRm(target, ...args);
    });

    const release = first.release();
    await cleanupStarted.promise;
    let reentrantAcquired = false;
    const secondPromise = manager.acquire(options).then((lock) => {
      reentrantAcquired = true;
      return lock;
    });
    await Promise.resolve();
    expect(reentrantAcquired).toBe(false);

    finishCleanup.resolve();
    await release;
    const second = await secondPromise;
    await expect(otherManager.acquire({
      targetPath, timeoutMs: 0, retry: { retries: 0 }, payload: async () => ({}),
    })).rejects.toMatchObject({ code: "file_lock_timeout" });

    rm.mockRestore();
    await second.release();
    expect(manager.heldEntries()).toEqual([]);
  });

  it("preserves callback and release failures from withFileLock", async () => {
    const directory = await tempRoot("fs-safe-lock-release-combined-");
    const targetPath = path.join(directory, "state.json");
    const lockPath = `${targetPath}.lock`;
    const managerKey = `release-combined-${Date.now()}-${Math.random()}`;
    const bodyError = new Error("protected work failed");
    const releaseError = Object.assign(new Error("release cleanup failed"), { code: "EIO" });
    const realRm = fs.rm.bind(fs);
    let rm: ReturnType<typeof vi.spyOn> | undefined;

    const error = await withFileLock(
      targetPath,
      { managerKey, payload: async () => ({}) },
      async () => {
        rm = vi.spyOn(fs, "rm").mockImplementation(async (target, ...args) => {
          if (path.basename(String(target)) === path.basename(lockPath)) throw releaseError;
          return await realRm(target, ...args);
        });
        throw bodyError;
      },
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      name: "SuppressedError",
      error: releaseError,
      suppressed: bodyError,
    });
    expect((await fs.lstat(lockPath)).isFile()).toBe(true);
    const manager = createFileLockManager(managerKey);
    expect(manager.heldEntries()).toHaveLength(1);

    rm?.mockRestore();
    await manager.drain();
    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.heldEntries()).toEqual([]);
  });
});
