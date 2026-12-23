import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireFileLockSync,
  type FileLockSyncAcquireOptions,
} from "../src/file-lock.js";
import { configureFsSafeNative } from "../src/native-config.js";
import {
  createSidecarLockManager,
  type SidecarLockAcquireOptions,
} from "../src/sidecar-lock.js";
import { useRealTempDirs } from "./helpers/vitest.js";
import { clearSyncAdmission, managerState, syncAdmissions, syncHeldLocks } from "./helpers/sidecar-lock-admission.js";

const { tempRoot } = useRealTempDirs();

function shadowCall<T extends object>(callback: T): T {
  return new Proxy(callback, {
    get(target, property, receiver) {
      if (property === "call") throw new Error("callback.call was observed");
      return Reflect.get(target, property, receiver);
    },
  });
}

describe("sidecar-lock admission option snapshots", () => {
  afterEach(() => {
    configureFsSafeNative({ mode: "auto" });
    vi.restoreAllMocks();
    clearSyncAdmission();
  });

  it("never turns an anonymous synchronous holder reentrant through a stateful accessor", async () => {
    const directory = await tempRoot("fs-safe-sync-owner-accessor-");
    const target = path.join(directory, "state.json");
    const held = acquireFileLockSync(target, { payload: () => ({ owner: "held" }) });
    const payload = vi.fn(() => ({ owner: "candidate" }));
    let ownerReads = 0;
    const options = {
      lockPath: path.join(directory, "alternate.lock"),
      payload,
      retry: { retries: 0 },
      timeoutMs: 0,
      get reentrantOwner() {
        ownerReads += 1;
        return ownerReads === 1 ? "candidate" : undefined;
      },
    };
    try {
      expect(() => acquireFileLockSync(target, options)).toThrow(expect.objectContaining({
        code: "file_lock_timeout",
        lockPath: options.lockPath,
      }));
      expect(ownerReads).toBe(1);
      expect(payload).toHaveBeenCalledOnce();
      expect(held.verifyStillHeld()).toBe(true);
    } finally {
      held.release();
    }
  });

  it("uses one async owner snapshot for completed reentrancy", async () => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-async-owner-accessor-");
    const target = path.join(directory, "state.json");
    const firstPath = path.join(directory, "first.lock");
    const alternatePath = path.join(directory, "alternate.lock");
    const key = `owner-accessor:${directory}`;
    const manager = createSidecarLockManager(key);
    const first = await manager.acquire({
      targetPath: target,
      staleMs: 30_000,
      lockPath: firstPath,
      reentrantOwner: "owner",
      payload: async () => ({ owner: "first" }),
    });
    const payload = vi.fn(async () => ({ owner: "candidate" }));
    let ownerReads = 0;
    let retainReads = 0;
    const options = {
      targetPath: target,
      staleMs: 30_000,
      lockPath: alternatePath,
      payload,
      get reentrantOwner() {
        ownerReads += 1;
        return ownerReads === 1 ? "owner" : "changed";
      },
      get retainOnExit() {
        retainReads += 1;
        return retainReads === 1;
      },
    };
    const nested = await manager.acquire(options);
    try {
      expect(nested.lockPath).toBe(firstPath);
      expect(ownerReads).toBe(1);
      expect(retainReads).toBe(1);
      expect([...managerState(key).held.values()][0]).toMatchObject({ retainOnExit: true });
      expect(payload).not.toHaveBeenCalled();
    } finally {
      await nested.release();
      await first.release();
    }
  });

  it("captures synchronous callback policies once across retries and preserves receivers",
    () => checkPolicyReads("sync"));
  it("captures async policies once except for byte-first per-attempt parsers",
    () => checkPolicyReads("async"));

  async function checkPolicyReads(mode: "sync" | "async") {
    const sync = mode === "sync";
    if (!sync) configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot(`fs-safe-${mode}-policy-accessor-`);
    const target = path.join(directory, "state.json");
    const lockPath = `${target}.lock`;
    const record = JSON.stringify({ createdAt: new Date().toISOString() });
    if (sync) fsSync.writeFileSync(lockPath, record);
    else await fs.writeFile(lockPath, record);

    const reads = new Map<string, number>();
    const read = (name: string) => reads.set(name, (reads.get(name) ?? 0) + 1);
    const payload = vi.fn(function (this: unknown) {
      expect(this).toBe(options);
      const value = { owner: "candidate" };
      return sync ? value : Promise.resolve(value);
    });
    const reclaim = vi.fn(function (this: unknown) {
      expect(this).toBe(sync ? options : undefined);
      return sync ? false : Promise.resolve(false);
    });
    const options = {
      lockPath,
      retry: { retries: 1, minTimeout: 0, maxTimeout: 0 },
      ...(sync ? { timeoutMs: Number.POSITIVE_INFINITY } : { targetPath: target, staleMs: 30_000 }),
      get payload() { read("payload"); return payload; },
      get metadata() { read("metadata"); return {}; },
      get parsePayload() { read("parsePayload"); return (raw: string) => JSON.parse(raw) as unknown; },
      get shouldReclaim() { read("shouldReclaim"); return reclaim; },
      get shouldRemoveStaleLock() { read("shouldRemoveStaleLock"); return sync ? () => false : async () => false; },
      get staleRecovery() { read("staleRecovery"); return "fail-closed" as const; },
      get onCompromised() { read("onCompromised"); return undefined; },
    };
    const timeout = { code: "file_lock_timeout" };
    if (sync) {
      expect(() => acquireFileLockSync(target, options as FileLockSyncAcquireOptions<Record<string, unknown>>))
        .toThrow(expect.objectContaining(timeout));
      expect(syncAdmissions().size).toBe(0);
    } else {
      const key = `policy-accessor:${directory}`;
      const manager = createSidecarLockManager(key);
      await expect(manager.acquire(options as SidecarLockAcquireOptions<Record<string, unknown>>))
        .rejects.toMatchObject(timeout);
      expect(managerState(key).admissions.size).toBe(0);
      expect(managerState(key).held.size).toBe(0);
    }
    expect(Object.fromEntries(reads)).toEqual({
      ...(sync ? {} : { metadata: 1 }),
      payload: 1, onCompromised: 1, parsePayload: sync ? 1 : 2,
      shouldReclaim: 1, shouldRemoveStaleLock: 1, staleRecovery: 1,
    });
    expect(payload).toHaveBeenCalledTimes(2);
    expect(reclaim).toHaveBeenCalledTimes(2);
  }

  it.each(["payload", "toJSON"] as const)(
    "cleans sync and async admission tokens when %s fails",
    async (stage) => {
      configureFsSafeNative({ mode: "off" });
      const directory = await tempRoot(`fs-safe-admission-callback-${stage}-`);
      const failure = new Error(`${stage} failed`);
      const makePayload = () => {
        if (stage === "payload") throw failure;
        return { toJSON: () => { throw failure; } };
      };
      const syncTarget = path.join(directory, "sync.json");
      expect(() => acquireFileLockSync(syncTarget, { payload: makePayload })).toThrow(failure);
      expect(syncAdmissions().size).toBe(0);
      expect(fsSync.existsSync(`${syncTarget}.lock`)).toBe(false);

      const asyncTarget = path.join(directory, "async.json");
      const key = `callback-failure:${stage}:${directory}`;
      const manager = createSidecarLockManager(key);
      await expect(manager.acquire({
        targetPath: asyncTarget,
        staleMs: 30_000,
        payload: async () => makePayload(),
      })).rejects.toBe(failure);
      expect(managerState(key).admissions.size).toBe(0);
      expect(managerState(key).held.size).toBe(0);
      await expect(fs.access(`${asyncTarget}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each(["sync", "async"] as const)(
    "cleans %s admission when a captured payload accessor throws",
    async (mode) => {
      configureFsSafeNative({ mode: "off" });
      const directory = await tempRoot(`fs-safe-${mode}-payload-accessor-failure-`);
      const target = path.join(directory, "state.json");
      const failure = new Error("payload accessor failed");
      let reads = 0;
      const payloadAccessor = {
        get payload(): () => Record<string, unknown> {
          reads += 1;
          throw failure;
        },
      };
      if (mode === "sync") {
        expect(() => acquireFileLockSync(target, payloadAccessor)).toThrow(failure);
        expect(syncAdmissions().size).toBe(0);
      } else {
        const key = `payload-accessor-failure:${directory}`;
        const manager = createSidecarLockManager(key);
        const asyncOptions = {
          targetPath: target,
          staleMs: 30_000,
        } as SidecarLockAcquireOptions<Record<string, unknown>>;
        Object.defineProperty(
          asyncOptions,
          "payload",
          Object.getOwnPropertyDescriptor(payloadAccessor, "payload")!,
        );
        await expect(manager.acquire(asyncOptions)).rejects.toBe(failure);
        expect(managerState(key).admissions.size).toBe(0);
        expect(managerState(key).held.size).toBe(0);
      }
      expect(reads).toBe(1);
      await expect(fs.access(`${target}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each(["synchronous", "asynchronous"])(
    "invokes all %s callbacks without observing a shadowed call property",
    async (mode) => {
      const sync = mode === "synchronous";
      if (!sync) configureFsSafeNative({ mode: "off" });
      const directory = await tempRoot(`fs-safe-${sync ? "sync" : "async"}-shadowed-call-`);
      const target = path.join(directory, "state.json");
      const lockPath = `${target}.lock`;
      const raw = JSON.stringify({ createdAt: "1970-01-01T00:00:00.000Z" });
      if (sync) fsSync.writeFileSync(lockPath, raw);
      else await fs.writeFile(lockPath, raw);
      let tick = (): void => undefined;
      const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
      vi.spyOn(globalThis, "setInterval").mockImplementationOnce(((callback: () => void) => {
        tick = callback;
        return timer;
      }) as typeof setInterval);
      vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
      let compromisedReads = 0;
      let removeReceiver: unknown;
      const payload = shadowCall(vi.fn(function (this: unknown) {
        expect(this).toBe(options);
        const value = { owner: "candidate" };
        return sync ? value : Promise.resolve(value);
      }));
      const shouldReclaim = shadowCall(vi.fn(function (this: unknown) {
        expect(this).toBe(sync ? options : undefined);
        return sync ? true : Promise.resolve(true);
      }));
      const shouldRemoveStaleLock = shadowCall(vi.fn(function (this: unknown) {
        removeReceiver = this;
        return sync ? true : Promise.resolve(true);
      }));
      const onCompromised = shadowCall(vi.fn(function (this: unknown) {
        expect(this).toBe(options);
      }));
      const options = {
        ...(sync ? {} : { targetPath: target }),
        lockPath, payload, staleMs: 1, staleRecovery: "remove-if-unchanged" as const,
        shouldReclaim, shouldRemoveStaleLock, compromiseCheckIntervalMs: 1,
      };
      Object.defineProperty(options, "onCompromised", {
        configurable: true,
        get() { compromisedReads += 1; return onCompromised; },
      });
      const lock = sync
        ? acquireFileLockSync(target, options as FileLockSyncAcquireOptions<Record<string, unknown>>)
        : await createSidecarLockManager(`shadowed-call:${directory}`).acquire(
          options as SidecarLockAcquireOptions<Record<string, unknown>>,
        );
      try {
        expect(compromisedReads).toBe(1);
        Object.defineProperty(options, "onCompromised", {
          configurable: true,
          get() { throw new Error("onCompromised was observed after admission"); },
        });
        expect(payload).toHaveBeenCalledTimes(2);
        expect(shouldReclaim).toHaveBeenCalledOnce();
        expect(shouldRemoveStaleLock).toHaveBeenCalledOnce();
        if (sync) {
          expect(removeReceiver).toBe(options);
          fsSync.unlinkSync(lock.lockPath);
          tick();
          expect(onCompromised).toHaveBeenCalledOnce();
        } else {
          expect(removeReceiver).not.toBe(options);
          expect(removeReceiver).toMatchObject({ lockPath, normalizedTargetPath: target });
          await fs.unlink(lock.lockPath);
          tick();
          await vi.waitFor(() => expect(onCompromised).toHaveBeenCalledOnce());
        }
      } finally {
        await lock.release();
      }
    },
  );
});

describe("sidecar-lock admission publication rollback", () => {
  afterEach(() => {
    configureFsSafeNative({ mode: "auto" });
    syncHeldLocks()?.clear();
    syncAdmissions()?.clear();
  });

  it("preserves a foreign synchronous owner inserted before conditional publication", async () => {
    const directory = await tempRoot("fs-safe-sync-admission-publication-");
    const target = path.join(directory, "state.json");
    const lockPath = path.join(directory, "candidate.lock");
    const foreign = { handle: {}, owner: "foreign" };
    let held!: Map<string, unknown>;

    expect(() => acquireFileLockSync(target, {
      lockPath,
      timeoutMs: 0,
      retry: { retries: 0 },
      payload: () => {
        held = syncHeldLocks();
        held.set(target, foreign);
        return { owner: "candidate" };
      },
    })).toThrow(expect.objectContaining({ code: "file_lock_timeout", lockPath }));
    expect(held.get(target)).toBe(foreign);
    expect(syncAdmissions().size).toBe(0);
    expect(fsSync.existsSync(lockPath)).toBe(false);
    held.clear();
  });

  it("preserves a foreign async owner inserted before conditional publication", async () => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-async-admission-publication-");
    const target = path.join(directory, "state.json");
    const lockPath = path.join(directory, "candidate.lock");
    const key = `admission-publication:${directory}`;
    const manager = createSidecarLockManager(key);
    const state = managerState(key);
    const foreign = { handle: {}, owner: "foreign" };

    try {
      await expect(manager.acquire({
        targetPath: target,
        staleMs: 30_000,
        lockPath,
        timeoutMs: 0,
        retry: { retries: 0 },
        payload: async () => {
          state.held.set(target, foreign);
          return { owner: "candidate" };
        },
      })).rejects.toMatchObject({ code: "file_lock_timeout", lockPath });
      expect(state.held.get(target)).toBe(foreign);
      expect(state.admissions.size).toBe(0);
      await expect(fs.access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      state.held.clear();
      state.admissions.clear();
    }
  });
});
