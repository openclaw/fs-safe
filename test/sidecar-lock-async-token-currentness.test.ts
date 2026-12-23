import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureFsSafeNative } from "../src/native-config.js";
import { root } from "../src/root.js";
import type { HeldSidecarLock } from "../src/sidecar-lock-acquire.js";
import {
  createSidecarLockManager,
  type SidecarLockAcquireOptions,
} from "../src/sidecar-lock.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { useRealTempDirs } from "./helpers/vitest.js";
import { deferred } from "./helpers/deferred.js";
import { managerState, requiredNativeMode, rejection, freshProbe } from "./helpers/sidecar-lock-admission.js";

const { tempRoot } = useRealTempDirs();
type Authority = "raw" | "root";

const authorities = ["raw", "root"] as const;
const losses = ["token", "holder"] as const;
const originalRaw = JSON.stringify({ owner: "external" });

async function admission(authority: Authority, stale = false) {
  configureFsSafeNative({ mode: requiredNativeMode() });
  const directory = await tempRoot(`fs-safe-admission-${authority}-`);
  const targetPath = path.join(directory, "state.json");
  const lockPath = `${targetPath}.lock`;
  if (stale) await fs.writeFile(lockPath, originalRaw);
  const lockRoot = authority === "root" ? await root(directory) : undefined;
  const manager = createSidecarLockManager(directory);
  const state = managerState<HeldSidecarLock>(directory);
  const candidate = {
    targetPath, lockRoot, staleMs: stale ? 0 : 30_000, timeoutMs: 0, retry: { retries: 0 },
    payload: async () => ({ owner: "candidate" }),
  };
  async function probe() {
    await freshProbe(manager, targetPath, lockRoot);
    await manager.drain();
  }
  return { directory, lockPath, manager, state, candidate, probe };
}

async function heldFixture(authority: Authority) {
  const fixture = await admission(authority);
  const { targetPath, lockRoot } = fixture.candidate;
  const holder = await fixture.manager.acquire({
    targetPath, lockRoot, staleMs: 30_000, payload: async () => ({ owner: "holder" }),
  });
  return { ...fixture, holder };
}

async function boundary(authority: Authority, loss: "token" | "holder", stale: boolean) {
  const fixture = await admission(authority, stale);
  const { directory, state } = fixture;
  const normalized = path.join(await fs.realpath(directory), "state.json");
  const replacement = { lockPath: "replacement" } as HeldSidecarLock;
  const unrelatedPath = path.join(directory, "unrelated.json");
  const unrelated = { lockPath: "unrelated" } as HeldSidecarLock;
  const mutate = vi.fn(() => {
    if (loss === "token") state.admissions.clear();
    else state.held.set(normalized, replacement);
    state.held.set(unrelatedPath, unrelated);
  });
  function checkState() {
    expect(mutate).toHaveBeenCalled();
    expect(state.held.get(unrelatedPath)).toBe(unrelated);
    if (loss === "holder") expect(state.held.get(normalized)).toBe(replacement);
    else expect(state.held.has(normalized)).toBe(false);
    expect(state.admissions.size).toBe(0);
  }
  function reset() {
    state.held.delete(normalized);
    state.held.delete(unrelatedPath);
  }
  return { ...fixture, mutate, checkState, reset };
}

function pauseRawObservation(
  authority: Authority,
  lockPath: string,
  entered: ReturnType<typeof deferred>,
  resume: ReturnType<typeof deferred>,
): void {
  const pause = async (candidate: string) => {
    if (candidate !== lockPath) return;
    __setFsSafeTestHooksForTest();
    entered.resolve();
    await resume.promise;
  };
  __setFsSafeTestHooksForTest(authority === "raw"
    ? { beforeSidecarLockSnapshotOpen: pause }
    : { beforeRootReadFinalFence: pause });
}

afterEach(() => {
  configureFsSafeNative({ mode: "auto" });
  __setFsSafeTestHooksForTest();
  vi.restoreAllMocks();
});

describe("async sidecar admission token currentness", () => {
  it.each(["raw", "root"] as const)(
    "rejects token loss after a suspended retained-holder observation for $authority",
    async (authority) => {
      const { candidate, manager, holder, state, probe } = await heldFixture(authority);
      const originalHeld = state.held.get(holder.normalizedTargetPath)!;
      const originalRaw = await fs.readFile(holder.lockPath, "utf8");
      const entered = deferred(), resume = deferred();
      const parser = vi.fn((raw: string) => JSON.parse(raw) as unknown);
      let parserAccessorCalls = 0;
      const options: SidecarLockAcquireOptions<Record<string, unknown>> = {
        ...candidate, lockPath: holder.lockPath,
      };
      Object.defineProperty(options, "parsePayload", {
        get() { parserAccessorCalls += 1; return parser; },
      });
      pauseRawObservation(authority, holder.lockPath, entered, resume);
      const acquiring = manager.acquire(options);
      await entered.promise;
      state.admissions.clear();
      resume.resolve();
      try {
        expect(await rejection(acquiring)).toMatchObject({ code: "file_lock_timeout" });
        expect(parserAccessorCalls).toBe(0);
        expect(parser).not.toHaveBeenCalled();
        expect(state.held.get(holder.normalizedTargetPath)).toBe(originalHeld);
        expect(await fs.readFile(holder.lockPath, "utf8")).toBe(originalRaw);
        expect(state.admissions.size).toBe(0);
      } finally {
        resume.resolve();
        __setFsSafeTestHooksForTest();
        await holder.release().catch(() => undefined);
        await acquiring.catch(() => undefined);
      }
      await probe();
    },
  );

  it.each(
    (["accessor", "parser"] as const).flatMap((stage) =>
      authorities.map((authority) => ({ authority, stage }))),
  )("rejects retained-holder $stage token loss and preserves replacements for $authority",
    async ({ authority, stage }) => {
      const { directory, candidate, manager, holder, state, probe } = await heldFixture(authority);
      const unrelatedTarget = path.join(directory, "unrelated.json");
      const normalized = holder.normalizedTargetPath;
      const originalHeld = state.held.get(normalized)!;
      const replacement = { lockPath: "replacement" } as HeldSidecarLock;
      const unrelated = { lockPath: "unrelated" } as HeldSidecarLock;
      const loseToken = () => {
        state.admissions.clear();
        state.held.set(normalized, replacement);
        state.held.set(unrelatedTarget, unrelated);
      };
      const parser = vi.fn((raw: string) => {
        if (stage === "parser") loseToken();
        return JSON.parse(raw) as unknown;
      });
      let accessorCalls = 0;
      const options: SidecarLockAcquireOptions<Record<string, unknown>> = {
        ...candidate,
        ...(stage === "parser" ? { lockPath: holder.lockPath } : {}),
      };
      Object.defineProperty(options, "parsePayload", {
        get() {
          accessorCalls += 1;
          if (stage === "accessor") loseToken();
          return parser;
        },
      });
      try {
        expect(await rejection(manager.acquire(options))).toMatchObject({ code: "file_lock_timeout" });
        expect(accessorCalls).toBe(1);
        expect(parser).toHaveBeenCalledTimes(stage === "parser" ? 1 : 0);
        expect(state.held.get(normalized)).toBe(replacement);
        expect(state.held.get(unrelatedTarget)).toBe(unrelated);
        expect(state.admissions.size).toBe(0);
      } finally {
        state.held.set(normalized, originalHeld);
        state.held.delete(unrelatedTarget);
        await holder.release().catch(() => undefined);
      }
      await probe();
    });

  it.each(["raw", "root"] as const)(
    "rechecks a retained holder released by its parser accessor for $authority",
    async (authority) => {
      const { candidate, manager, holder, state, probe } = await heldFixture(authority);
      let release: Promise<void> | undefined;
      const parser = vi.fn((raw: string) => JSON.parse(raw) as unknown);
      const options = candidate;
      Object.defineProperty(options, "parsePayload", {
        get() { release ??= holder.release(); return parser; },
      });
      try {
        expect(await rejection(manager.acquire(options))).toMatchObject({ code: "file_lock_timeout" });
        await release;
        expect(parser).not.toHaveBeenCalled();
        expect(state.held.size).toBe(0);
        expect(state.admissions.size).toBe(0);
      } finally {
        await release?.catch(() => undefined);
        await holder.release().catch(() => undefined);
      }
      await probe();
    },
  );

  it.each(
    (["observation", "accessor", "parser", "reclaim", "removal"] as const).flatMap((stage) =>
      authorities.map((authority) => ({ authority, stage }))),
  )("rejects ordinary EEXIST $stage token loss before mutation for $authority",
    async ({ authority, stage }) => {
      const { candidate, directory, lockPath, manager, state, probe } = await admission(authority, true);
      const normalized = path.join(await fs.realpath(directory), "state.json");
      const unrelatedTarget = path.join(directory, "unrelated.json");
      const replacement = { lockPath: "replacement" } as HeldSidecarLock;
      const unrelated = { lockPath: "unrelated" } as HeldSidecarLock;
      const entered = deferred(), resume = deferred();
      const loseToken = () => {
        manager.reset();
        state.held.set(normalized, replacement);
        state.held.set(unrelatedTarget, unrelated);
      };
      const suspendAndLose = async () => {
        entered.resolve();
        await resume.promise;
      };
      if (stage === "observation") pauseRawObservation(authority, lockPath, entered, resume);
      const parser = vi.fn((raw: string) => {
        if (stage === "parser") loseToken();
        return JSON.parse(raw) as unknown;
      });
      let accessorCalls = 0;
      const reclaim = vi.fn(async () => {
        if (stage === "reclaim") await suspendAndLose();
        return stage === "removal";
      });
      const remove = vi.fn(async () => {
        if (stage === "removal") await suspendAndLose();
        return true;
      });
      const options: SidecarLockAcquireOptions<Record<string, unknown>> = {
        ...candidate,
        shouldReclaim: reclaim,
        staleRecovery: "remove-if-unchanged",
        shouldRemoveStaleLock: remove,
      };
      Object.defineProperty(options, "parsePayload", {
        get() {
          accessorCalls += 1;
          if (stage === "accessor") loseToken();
          return parser;
        },
      });
      const acquiring = manager.acquire(options);
      if (stage === "observation" || stage === "reclaim" || stage === "removal") {
        await entered.promise;
        loseToken();
        resume.resolve();
      }
      try {
        expect(await rejection(acquiring)).toMatchObject({ code: "file_lock_timeout" });
        expect(state.held.get(normalized)).toBe(replacement);
        expect(state.held.get(unrelatedTarget)).toBe(unrelated);
        expect(state.admissions.size).toBe(0);
        expect(await fs.readFile(lockPath, "utf8")).toBe(originalRaw);
        await expect(fs.access(`${lockPath}.reclaim`)).rejects.toMatchObject({ code: "ENOENT" });
        expect(accessorCalls).toBe(stage === "observation" ? 0 : 1);
        if (stage === "accessor") expect(parser).not.toHaveBeenCalled();
        if (stage === "observation" || stage === "accessor" || stage === "parser") {
          expect(reclaim).not.toHaveBeenCalled();
        }
        if (stage !== "removal") expect(remove).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
        __setFsSafeTestHooksForTest();
        state.held.delete(normalized);
        state.held.delete(unrelatedTarget);
        await acquiring.catch(() => undefined);
        await fs.rm(lockPath, { force: true });
      }
      await probe();
    });
});

describe("async sidecar admission boundary currentness", () => {
  it.each(
    authorities.flatMap((authority) =>
      losses.flatMap((loss) =>
        (["metadata", "onCompromised"] as const).map((stage) => ({ authority, loss, stage })))),
  )("stops after $loss loss from the $stage getter for $authority", async ({ authority, loss, stage }) => {
    const { candidate, lockPath, manager, mutate, checkState, reset, probe } = await boundary(authority, loss, false);
    const metadata = vi.fn(() => {
      if (stage === "metadata") mutate();
      return {};
    });
    const compromised = vi.fn(() => {
      if (stage === "onCompromised") mutate();
      return () => undefined;
    });
    const parser = vi.fn(() => JSON.parse);
    Object.defineProperties(candidate, {
      metadata: { get: metadata },
      onCompromised: { get: compromised },
      parsePayload: { get: parser },
    });
    await expect(manager.acquire(candidate)).rejects.toMatchObject({ code: "file_lock_timeout" });
    expect(metadata).toHaveBeenCalledOnce();
    expect(compromised).toHaveBeenCalledTimes(stage === "onCompromised" ? 1 : 0);
    expect(parser).not.toHaveBeenCalled();
    checkState();
    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    reset();
    await probe();
  });

  const staleStages = [
    "observation", "parserAccessor", "parserCallback", "shouldReclaimGetter",
    "shouldRemoveGetter", "staleRecoveryGetter", "reclaimCallback",
    "revalidation", "removalCallback",
  ] as const;

  it.each(
    authorities.flatMap(authority => losses.flatMap(loss =>
      staleStages.map(stage => ({ authority, loss, stage })))),
  )("stops stale admission after $loss loss at $stage for $authority",
    async ({ authority, loss, stage }) => {
      const { candidate, lockPath, manager, mutate, checkState, reset, probe } = await boundary(authority, loss, true);
      let observations = 0;
      const visit = (point: typeof staleStages[number]) => {
        if (stage === point && !mutate.mock.calls.length) mutate();
      };
      const parser = vi.fn((raw: string) => {
        visit("parserCallback");
        return JSON.parse(raw) as unknown;
      });
      const reclaim = vi.fn(async () => { visit("reclaimCallback"); return true; });
      const remove = vi.fn(async () => { visit("removalCallback"); return true; });
      const observe = (path: string) => {
        if (path !== lockPath) return;
        observations += 1;
        if (observations === 1) visit("observation");
        if (observations === 2) visit("revalidation");
      };
      __setFsSafeTestHooksForTest(authority === "raw"
        ? { beforeSidecarLockSnapshotOpen: observe }
        : { beforeRootReadFinalFence: observe });
      const getters = {
        parsePayload: vi.fn(() => { visit("parserAccessor"); return parser; }),
        shouldReclaim: vi.fn(() => { visit("shouldReclaimGetter"); return reclaim; }),
        shouldRemoveStaleLock: vi.fn(() => { visit("shouldRemoveGetter"); return remove; }),
        staleRecovery: vi.fn(() => { visit("staleRecoveryGetter"); return "remove-if-unchanged"; }),
      };
      for (const [name, get] of Object.entries(getters)) Object.defineProperty(candidate, name, { get });
      const reached = (point: typeof staleStages[number]) => Number(staleStages.indexOf(stage) >= staleStages.indexOf(point));
      try {
        await expect(manager.acquire(candidate)).rejects.toMatchObject({ code: "file_lock_timeout" });
        expect(getters.parsePayload).toHaveBeenCalledTimes(reached("parserAccessor"));
        expect(parser).toHaveBeenCalledTimes(stage === "removalCallback" ? 3 : reached("parserCallback"));
        expect(getters.shouldReclaim).toHaveBeenCalledTimes(reached("shouldReclaimGetter"));
        expect(getters.shouldRemoveStaleLock).toHaveBeenCalledTimes(reached("shouldRemoveGetter"));
        expect(getters.staleRecovery).toHaveBeenCalledTimes(reached("staleRecoveryGetter"));
        expect(reclaim).toHaveBeenCalledTimes(reached("reclaimCallback"));
        expect(remove).toHaveBeenCalledTimes(reached("removalCallback"));
        checkState();
        expect(await fs.readFile(lockPath, "utf8")).toBe(originalRaw);
        await expect(fs.access(`${lockPath}.reclaim`)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        __setFsSafeTestHooksForTest();
        reset();
        await fs.rm(lockPath, { force: true });
      }
      await probe();
    });
});
