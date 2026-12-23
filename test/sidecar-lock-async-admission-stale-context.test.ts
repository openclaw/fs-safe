import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureFsSafeNative } from "../src/native-config.js";
import { createSidecarLockManager, type SidecarLockHandle } from "../src/sidecar-lock.js";
import type { HeldSidecarLock } from "../src/sidecar-lock-acquire.js";
import { useRealTempDirs } from "./helpers/vitest.js";
import { deferred } from "./helpers/deferred.js";
import { managerState, rejection } from "./helpers/sidecar-lock-admission.js";

const { tempRoot } = useRealTempDirs();

afterEach(() => {
  configureFsSafeNative({ mode: "auto" });
  vi.restoreAllMocks();
});

async function inactiveChild() {
  configureFsSafeNative({ mode: "off" });
  const directory = await tempRoot("fs-safe-async-inactive-child-");
  const manager = createSidecarLockManager(directory);
  const target = (name: string) => ({ targetPath: path.join(directory, name), staleMs: 30_000 });
  return { directory, manager, a: target("a.json"), b: target("b.json"), c: target("c.json") };
}

describe("async stale-policy admission ancestry", () => {
  it("filters an inactive child while retaining its active ancestor snapshot", async () => {
    const { directory, manager, a, b, c } = await inactiveChild();
    vi.resetModules();
    const reloaded = (await import("../src/sidecar-lock.js")).createSidecarLockManager(directory);
    const during = deferred();
    const after = deferred();
    const nestedPayload = vi.fn(async () => ({ owner: "nested-a" }));
    let whileAncestorActive: Promise<void> | undefined;
    let afterAncestorReleased: Promise<SidecarLockHandle> | undefined;
    let nestedError: unknown;
    const outer = await manager.acquire({
      ...a,
      payload: async () => {
        const middle = await manager.acquire({
          ...b,
          payload: async () => {
            whileAncestorActive = Promise.resolve().then(async () => {
              await during.promise;
              nestedError = await rejection(reloaded.acquire({
                ...a,
                timeoutMs: Number.POSITIVE_INFINITY, retry: {}, payload: nestedPayload,
              }));
              const reacquiredB = await manager.acquire({
                ...b,
                payload: async () => ({ owner: "new-b" }),
              });
              const unrelated = await manager.acquire({
                ...c,
                payload: async () => ({ owner: "c" }),
              });
              await unrelated.release();
              await reacquiredB.release();
            });
            afterAncestorReleased = Promise.resolve().then(async () => {
              await after.promise;
              return await reloaded.acquire({
                ...a,
                payload: async () => ({ owner: "after-a" }),
              });
            });
            return { owner: "middle-b" };
          },
        });
        await middle.release();
        during.resolve();
        await whileAncestorActive;
        return { owner: "outer-a" };
      },
    });
    expect(nestedError).toMatchObject({ code: "file_lock_timeout" });
    expect(nestedPayload).not.toHaveBeenCalled();
    await outer.release();
    after.resolve();
    const detached = await afterAncestorReleased!;
    try {
      expect(await detached.verifyStillHeld()).toBe(true);
    } finally {
      await detached.release();
      await manager.drain();
      await reloaded.drain();
    }
  });

  it.each(["parsePayload", "shouldReclaim", "shouldRemoveStaleLock"] as const)(
    "scopes %s cycles and preserves cleanup",
    async (stage) => {
      configureFsSafeNative({ mode: "off" });
      const directory = await tempRoot(`fs-safe-async-stale-cycle-${stage}-`);
      const targetPath = path.join(directory, "state.json");
      const lockPath = `${targetPath}.lock`;
      const nestedLockPath = path.join(directory, "nested.lock");
      const original = JSON.stringify({ owner: "external" });
      await fs.writeFile(lockPath, original);
      const key = `stale-cycle:${stage}:${directory}`;
      const manager = createSidecarLockManager(key);
      const nestedPayload = vi.fn(async () => ({ owner: "nested" }));
      let nested: Promise<SidecarLockHandle> | undefined;
      let nestedError: unknown;
      let launchCompletion: Promise<void> | undefined;
      const launch = async () => {
        nested ??= manager.acquire({
          targetPath,
          lockPath: nestedLockPath,
          staleMs: 30_000,
          timeoutMs: Number.POSITIVE_INFINITY,
          retry: {},
          payload: nestedPayload,
        });
        nestedError = await rejection(nested);
      };
      const options = {
        targetPath,
        staleMs: 0,
        timeoutMs: 0,
        retry: { retries: 0 },
        payload: async () => ({ owner: "candidate" }),
        ...(stage === "parsePayload" ? {
          parsePayload: (raw: string) => {
            launchCompletion ??= launch();
            return JSON.parse(raw) as unknown;
          },
          shouldReclaim: async () => false,
        } : stage === "shouldReclaim" ? {
          shouldReclaim: async () => { await launch(); return false; },
        } : {
          shouldReclaim: async () => true,
          staleRecovery: "remove-if-unchanged" as const,
          shouldRemoveStaleLock: async () => { await launch(); return false; },
        }),
      };
      const outerError = await rejection(manager.acquire(options));
      await launchCompletion;
      expect(outerError).toMatchObject({
        code: stage === "shouldRemoveStaleLock" ? "file_lock_stale" : "file_lock_timeout",
      });
      expect(nestedError).toMatchObject({ code: "file_lock_timeout" });
      expect(nestedPayload).not.toHaveBeenCalled();
      expect(managerState<HeldSidecarLock>(key).admissions.size).toBe(0);
      expect(managerState<HeldSidecarLock>(key).held.size).toBe(0);
      expect(await fs.readFile(lockPath, "utf8")).toBe(original);
      await manager.drain();
    },
  );

  it("preserves an awaited release failure and clears the callback admission", async () => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-async-context-release-failure-");
    const targetPath = path.join(directory, "state.json");
    const key = `context-release-failure:${directory}`;
    const manager = createSidecarLockManager(key);
    const holder = await manager.acquire({
      targetPath, staleMs: 30_000,
      payload: async () => ({ owner: "holder" }),
    });
    const releaseError = new Error("release failed");
    const remove = vi.spyOn(fs, "rm").mockRejectedValueOnce(releaseError);
    try {
      const failed = manager.acquire({
        targetPath, staleMs: 30_000,
        reentrantOwner: "candidate",
        payload: async () => {
          await holder.release();
          return { owner: "candidate" };
        },
      });
      expect(await rejection(failed)).toBe(releaseError);
      expect(managerState<HeldSidecarLock>(key).admissions.size).toBe(0);
      expect(managerState<HeldSidecarLock>(key).held.size).toBe(1);
    } finally {
      remove.mockRestore();
      await manager.drain();
    }
    expect(managerState<HeldSidecarLock>(key).held.size).toBe(0);
  });
});

describe("async sidecar admission scope lifecycle", () => {
  it("keeps active ancestors behind an inactive child scope without retaining the child", async () => {
    const { directory, manager, a, b, c } = await inactiveChild();
    const sameDomainWrapper = createSidecarLockManager(directory);
    const otherDomain = createSidecarLockManager(`inactive-child-other:${directory}`);
    vi.resetModules();
    const secondGraph = await import("../src/sidecar-lock.js");
    const copiedDomainWrapper = secondGraph.createSidecarLockManager(directory);
    const startWhileAActive = deferred();
    const whileAActiveDone = deferred();
    const startAfterARelease = deferred();
    const rejectedPayload = vi.fn(async () => ({ owner: "rejected-a" }));
    const allowedPayload = vi.fn(async () => ({ owner: "allowed" }));
    let descendantError: unknown;
    let detached: Promise<void> | undefined;
    let afterRelease: SidecarLockHandle | undefined;
    let outer: SidecarLockHandle | undefined;
    try {
      const acquiringA = manager.acquire({
        ...a, lockPath: path.join(directory, "outer-a.lock"),
        payload: async () => {
          const middle = await manager.acquire({
            ...b,
            payload: async () => {
              detached = (async () => {
                await startWhileAActive.promise;
                descendantError = await rejection(copiedDomainWrapper.acquire({
                  ...a, lockPath: path.join(directory, "rejected-a.lock"),
                  timeoutMs: Number.POSITIVE_INFINITY,
                  retry: {},
                  payload: rejectedPayload,
                }));
                const reacquiredB = await sameDomainWrapper.acquire({ ...b, payload: allowedPayload });
                await reacquiredB.release();
                const acquiredC = await sameDomainWrapper.acquire({ ...c, payload: allowedPayload });
                await acquiredC.release();
                const crossDomainA = await otherDomain.acquire({
                  ...a, lockPath: path.join(directory, "other-domain-a.lock"),
                  payload: allowedPayload,
                });
                await crossDomainA.release();
                whileAActiveDone.resolve();
                await startAfterARelease.promise;
                afterRelease = await copiedDomainWrapper.acquire({ ...a, payload: allowedPayload });
              })();
              return { owner: "middle-b" };
            },
          });
          await middle.release();
          startWhileAActive.resolve();
          await whileAActiveDone.promise;
          return { owner: "outer-a" };
        },
      });
      outer = await acquiringA;
      expect(descendantError).toMatchObject({ code: "file_lock_timeout" });
      expect(rejectedPayload).not.toHaveBeenCalled();
      expect(allowedPayload).toHaveBeenCalledTimes(3);
      await outer.release();
      outer = undefined;
      startAfterARelease.resolve();
      await detached;
      expect(afterRelease).toBeDefined();
      expect(await afterRelease!.verifyStillHeld()).toBe(true);
      expect(allowedPayload).toHaveBeenCalledTimes(4);
    } finally {
      startWhileAActive.resolve();
      whileAActiveDone.resolve();
      startAfterARelease.resolve();
      await detached?.catch(() => undefined);
      await afterRelease?.release().catch(() => undefined);
      await outer?.release().catch(() => undefined);
      await manager.drain();
      await copiedDomainWrapper.drain();
      await otherDomain.drain();
    }
  });
});
