import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "./helpers/deferred.js";
import { expectFsSafeError } from "./helpers/security.js";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import { fileStore } from "../src/file-store.js";
import { acquireFileLock, acquireFileLockSync } from "../src/file-lock.js";
import { configureFsSafeLocks, getFsSafeLockConfig } from "../src/lock-config.js";
import { createSidecarLockManager } from "../src/sidecar-lock.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";

const { tempRoot } = useTempDirs();
const staleRaw = JSON.stringify({ createdAt: "2000-01-01T00:00:00.000Z" });

async function sidecar() {
  const targetPath = path.join(await tempRoot("fs-safe-sidecar-"), "state.json");
  const lockPath = `${targetPath}.lock`;
  return { targetPath, lockPath, options: { targetPath, lockPath, staleMs: 1 } };
}

async function managedSidecar() {
  const fixture = await sidecar();
  return { ...fixture, manager: createSidecarLockManager(fixture.targetPath) };
}

function singleAttempt() {
  return { timeoutMs: 1, retry: { retries: 0 }, payload: async () => ({ createdAt: new Date().toISOString() }) };
}

afterEach(() => {
  __setFsSafeTestHooksForTest();
  vi.restoreAllMocks();
  configureFsSafeLocks({
    retry: undefined,
    staleMs: undefined,
    staleRecovery: "fail-closed",
    timeoutMs: undefined,
  });
});

describe("sidecar lock regressions", () => {
  it("does not delete a fresh sidecar lock during stale reclaim or old release", async () => {
    const { manager, lockPath, options } = await managedSidecar();
    const held = await manager.acquire({
      ...options,
      payload: async () => ({ createdAt: "2000-01-01T00:00:00.000Z" }),
    });

    await fsp.writeFile(lockPath, JSON.stringify({ createdAt: new Date().toISOString() }));
    await held.release();
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toContain("createdAt");

    let replaced = false;
    await expect(
      manager.acquire({
        ...options, ...singleAttempt(),
        shouldReclaim: async () => {
          if (!replaced) {
            replaced = true;
            await fsp.writeFile(
              lockPath,
              JSON.stringify({ createdAt: "2999-01-01T00:00:00.000Z" }),
            );
            return true;
          }
          return false;
        },
      }),
    ).rejects.toMatchObject({ code: "file_lock_timeout" });
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toContain("2999");
  });

  it("keeps internal sidecar lock identity out of user payloads", async () => {
    const { manager, lockPath, options } = await managedSidecar();
    const lock = await manager.acquire({
      ...options,
      payload: async () => ({ createdAt: "2999-01-01T00:00:00.000Z", owner: "caller" }),
    });
    const raw = await fsp.readFile(lockPath, "utf8");
    expect(JSON.parse(raw)).toEqual({
      createdAt: "2999-01-01T00:00:00.000Z",
      owner: "caller",
    });
    await lock.release();

    const payloads: Array<Record<string, unknown> | null> = [];
    await fsp.writeFile(lockPath, raw, "utf8");
    await expect(
      manager.acquire({
        ...options, ...singleAttempt(),
        shouldReclaim: async ({ payload }) => {
          payloads.push(payload);
          return false;
        },
      }),
    ).rejects.toMatchObject({ code: "file_lock_timeout" });
    expect(payloads).toEqual([{ createdAt: "2999-01-01T00:00:00.000Z", owner: "caller" }]);
  });

  it("retries when a contended sidecar disappears during stale detection", async () => {
    const { manager, lockPath, options } = await managedSidecar();
    await fsp.writeFile(lockPath, staleRaw);

    const lock = await manager.acquire({
      ...options,
      timeoutMs: 1_000,
      retry: { retries: 3, minTimeout: 1, maxTimeout: 1 },
      payload: async () => ({ createdAt: new Date().toISOString(), owner: "next" }),
      shouldReclaim: async () => {
        await fsp.rm(lockPath, { force: true });
        return true;
      },
    });
    try {
      await expect(fsp.readFile(lockPath, "utf8")).resolves.toContain("next");
    } finally {
      await lock.release();
    }
  });

  it("removes a stale sidecar only after caller approval under the reclaim guard", async () => {
    const { manager, lockPath, options } = await managedSidecar();
    await fsp.writeFile(lockPath, staleRaw);

    const seen: Array<Record<string, unknown> | null> = [];
    const lock = await manager.acquire({
      ...options,
      staleRecovery: "remove-if-unchanged",
      payload: async () => ({ createdAt: new Date().toISOString(), owner: "next" }),
      shouldReclaim: async () => true,
      shouldRemoveStaleLock: async (snapshot) => {
        expect(snapshot.lockPath).toBe(lockPath);
        expect(snapshot.raw).toContain("2000-01-01T00:00:00.000Z");
        seen.push(snapshot.payload);
        return true;
      },
    });
    try {
      expect(seen).toEqual([{ createdAt: "2000-01-01T00:00:00.000Z" }]);
      await expect(fsp.readFile(lockPath, "utf8")).resolves.toContain("next");
      await expect(fsp.stat(`${lockPath}.reclaim`)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await lock.release();
    }
  });

  it("fails closed when stale removal is not explicitly approved", async () => {
    const { manager, lockPath, options } = await managedSidecar();
    await fsp.writeFile(lockPath, staleRaw);

    await expect(
      manager.acquire({
        ...options,
        retry: { retries: 0 },
        staleRecovery: "remove-if-unchanged",
        payload: async () => ({ createdAt: new Date().toISOString() }),
        shouldReclaim: async () => true,
      }),
    ).rejects.toMatchObject({ code: "file_lock_stale" });
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toContain("2000");
    await expect(fsp.stat(`${lockPath}.reclaim`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes stale reclaimers so a replacement lock cannot be deleted", async () => {
    const { lockPath, options } = await sidecar();
    await fsp.writeFile(lockPath, staleRaw);

    const firstApproval = deferred();
    const firstApprovalEntered = deferred();
    const firstManager = createSidecarLockManager(`fs-safe-first-reclaimer-${Date.now()}`);
    const secondManager = createSidecarLockManager(`fs-safe-second-reclaimer-${Date.now()}`);
    const secondRemoval = vi.fn(async () => true);

    const firstAcquire = firstManager.acquire({
      ...options,
      staleRecovery: "remove-if-unchanged",
      payload: async () => ({ createdAt: "2999-01-01T00:00:00.000Z", owner: "first" }),
      shouldReclaim: async ({ payload }) => payload?.createdAt === "2000-01-01T00:00:00.000Z",
      shouldRemoveStaleLock: async () => {
        firstApprovalEntered.resolve();
        await firstApproval.promise;
        return true;
      },
    });
    await firstApprovalEntered.promise;

    const secondAcquire = secondManager.acquire({
      ...options,
      timeoutMs: 50,
      retry: { retries: 20, minTimeout: 1, maxTimeout: 2 },
      staleRecovery: "remove-if-unchanged",
      payload: async () => ({ createdAt: new Date().toISOString(), owner: "second" }),
      shouldReclaim: async ({ payload }) => payload?.createdAt === "2000-01-01T00:00:00.000Z",
      shouldRemoveStaleLock: secondRemoval,
    });
    const secondAcquireResult = expect(secondAcquire).rejects.toMatchObject({ code: "file_lock_timeout" });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(secondRemoval).not.toHaveBeenCalled();
    firstApproval.resolve();
    const firstLock = await firstAcquire;
    await secondAcquireResult;
    expect(secondRemoval).not.toHaveBeenCalled();
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toContain("first");
    await firstLock.release();
  });

  it("fails closed when a crashed reclaimer leaves its guard behind", async () => {
    const { manager, lockPath, options } = await managedSidecar();
    const reclaimGuardPath = `${lockPath}.reclaim`;
    await fsp.mkdir(reclaimGuardPath);

    await expect(
      manager.acquire({
        ...options,
        timeoutMs: 5,
        retry: { retries: 1, minTimeout: 1, maxTimeout: 1 },
        staleRecovery: "remove-if-unchanged",
        payload: async () => ({ createdAt: new Date().toISOString() }),
        shouldReclaim: async () => true,
        shouldRemoveStaleLock: async () => true,
      }),
    ).rejects.toMatchObject({ code: "file_lock_timeout" });
    expect((await fsp.stat(reclaimGuardPath)).isDirectory()).toBe(true);
    await expect(fsp.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not remove a reclaim guard owned by another synchronous acquirer", async () => {
    const { targetPath, lockPath } = await sidecar();
    const reclaimGuardPath = `${lockPath}.reclaim`;
    await fsp.writeFile(lockPath, staleRaw);
    await fsp.mkdir(reclaimGuardPath);

    expect(() =>
      acquireFileLockSync(targetPath, {
        staleMs: 1,
        timeoutMs: 0,
        retry: { retries: 0 },
        staleRecovery: "remove-if-unchanged",
        payload: () => ({ createdAt: new Date().toISOString() }),
        shouldReclaim: () => true,
        shouldRemoveStaleLock: () => true,
      }),
    ).toThrow(expect.objectContaining({ code: "file_lock_timeout" }));
    expect((await fsp.stat(reclaimGuardPath)).isDirectory()).toBe(true);
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toContain("2000");
  });

  it("registers one process-exit cleanup for many lock manager domains", async () => {
    const base = await tempRoot("fs-safe-sidecar-exit-listener-");
    const before = process.listenerCount("exit");

    for (let index = 0; index < 12; index += 1) {
      const lock = await acquireFileLock(path.join(base, `state-${index}.json`), {
        payload: async () => ({ index }),
      });
      await lock.release();
    }

    expect(process.listenerCount("exit")).toBeLessThanOrEqual(before + 1);
  });

  it("backfills reclaim state created by an older package copy", async () => {
    const { lockPath, options } = await sidecar();
    await fsp.writeFile(lockPath, staleRaw);

    const managerKey = `fs-safe-legacy-manager-state-${Date.now()}`;
    const managers = Reflect.get(globalThis, Symbol.for("fsSafe.sidecarLockManagers")) as Map<
      string,
      { cleanupRegistered: boolean; held: Map<string, unknown> }
    >;
    managers.set(managerKey, { cleanupRegistered: true, held: new Map() });

    const manager = createSidecarLockManager(managerKey);
    const lock = await manager.acquire({
      ...options,
      staleRecovery: "remove-if-unchanged",
      payload: async () => ({ createdAt: new Date().toISOString(), owner: "next" }),
      shouldReclaim: async () => true,
      shouldRemoveStaleLock: async () => true,
    });
    await lock.release();
    managers.delete(managerKey);
    await expect(fsp.stat(`${lockPath}.reclaim`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans failed sidecar locks and preserves stale corrupt locks", async () => {
    const { manager, lockPath, options } = await managedSidecar();

    await expect(
      manager.acquire({
        ...options,
        payload: async () => {
          throw new Error("payload failed");
        },
      }),
    ).rejects.toThrow("payload failed");
    await expect(fsp.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });

    await fsp.writeFile(lockPath, "{", "utf8");
    await fsp.utimes(lockPath, new Date(0), new Date(0));
    await expect(manager.acquire({ ...options, ...singleAttempt() })).rejects.toMatchObject({ code: "file_lock_timeout" });
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toBe("{");
  });

  it("does not override a valid future createdAt with a skewed old mtime", async () => {
    const { manager, targetPath, lockPath, options } = await managedSidecar();
    await fsp.writeFile(
      lockPath,
      JSON.stringify({ createdAt: "2999-01-01T00:00:00.000Z", owner: "future-clock" }),
    );
    await fsp.utimes(lockPath, new Date(0), new Date(0));

    await expect(
      manager.acquire({
        ...options,
        timeoutMs: 0,
        retry: { retries: 0 },
        payload: async () => ({ createdAt: new Date().toISOString() }),
      }),
    ).rejects.toMatchObject({ code: "file_lock_timeout" });

    expect(() =>
      acquireFileLockSync(targetPath, {
        staleMs: 1,
        timeoutMs: 0,
        retry: { retries: 0 },
        payload: () => ({ createdAt: new Date().toISOString() }),
      }),
    ).toThrow(expect.objectContaining({ code: "file_lock_timeout" }));
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toContain("future-clock");
  });

  it("fails closed when an existing sidecar cannot be read", async () => {
    const { manager, lockPath, options } = await managedSidecar();
    await fsp.writeFile(lockPath, staleRaw);
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (String(args[0]) === lockPath && typeof args[1] === "number") {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return await realOpen(...args);
    });

    await expect(manager.acquire({ ...options, ...singleAttempt() })).rejects.toMatchObject({ code: "EACCES" });
  });

  itPosix("does not follow a sidecar replaced with a symlink during inspection", async () => {
    const { manager, targetPath, lockPath, options } = await managedSidecar();
    const oldLockPath = `${lockPath}.old`;
    const secretPath = path.join(path.dirname(targetPath), "secret.json");
    await fsp.writeFile(
      lockPath,
      JSON.stringify({ createdAt: "2000-01-01T00:00:00.000Z", owner: "original" }),
    );
    await fsp.writeFile(
      secretPath,
      JSON.stringify({ createdAt: "2999-01-01T00:00:00.000Z", secret: "do-not-read" }),
    );

    let swapped = false;
    __setFsSafeTestHooksForTest({
      beforeSidecarLockSnapshotOpen: async (inspectedPath) => {
        if (swapped || inspectedPath !== lockPath) return;
        swapped = true;
        await fsp.rename(lockPath, oldLockPath);
        await fsp.symlink(secretPath, lockPath);
      },
    });
    const observedPayloads: unknown[] = [];

    await expectFsSafeError(manager.acquire({
      ...options, ...singleAttempt(),
      shouldReclaim: async ({ payload }) => {
        observedPayloads.push(payload);
        return false;
      },
    }), "not-file");
    expect(observedPayloads).toEqual([]);
  });

  it("keeps lock config as explicit defaults, not global auto-locking", async () => {
    const base = await tempRoot("fs-safe-lock-config-");
    const statePath = path.join(base, "state.json");
    configureFsSafeLocks({ staleMs: 1, timeoutMs: 1, retry: { retries: 0 } });

    const unlocked = fileStore({ rootDir: base }).json<{ count: number }>("state.json");
    await unlocked.write({ count: 1 });
    await expect(fsp.stat(`${statePath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });

    const config = getFsSafeLockConfig();
    expect(config.staleRecovery).toBe("fail-closed");
    expect(config.timeoutMs).toBe(1);

    const lock = await acquireFileLock(path.join(base, "direct.json"), {
      payload: async () => ({ owner: "direct" }),
    });
    await lock.release();
  });
});
