import fsSync from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFileLockManager } from "../src/file-lock.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { realpathSync } from "../src/realpath.js";
import * as realpathOwner from "../src/realpath.js";
import { root } from "../src/root.js";
import { sidecarStagingPath } from "../src/sidecar-lock-staging.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import * as timing from "../src/timing.js";
import { readSidecarLockSnapshot } from "./helpers/sidecar-snapshot.js";
import { itPosix, useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();
afterEach(() => {
  __setFsSafeTestHooksForTest();
  __resetFsSafeNativeConfigForTest();
  vi.restoreAllMocks();
});

async function rootTarget() {
  const capability = await root(await tempRoot("sidecar-preopen-"));
  const target = path.join(capability.rootReal, "state");
  return { capability, target, lockPath: `${target}.lock` };
}

function replaceBeforeOpen(lockPath: string) {
  let descriptor: FileHandle | undefined;
  __setFsSafeTestHooksForTest({
    async afterPreOpenLstat(candidate) {
      if (candidate !== lockPath) return;
      __setFsSafeTestHooksForTest();
      await fs.rename(lockPath, `${lockPath}.old`);
      await fs.writeFile(lockPath, '{"owner":"replacement"}', { flag: "wx" });
    },
    afterOpen(candidate, handle) {
      if (candidate === lockPath) descriptor = handle;
    },
  });
  return () => descriptor;
}

itPosix.each(["root", "strict", "unlinked", "changed"] as const)(
  "keeps pre-open replacement separate from %s read authority", async (policy) => {
    const capability = await root(await tempRoot("sidecar-preopen-policy-"));
    const lockPath = path.join(capability.rootReal, "state.lock");
    await capability.create("state.lock", '{"owner":"original"}');
    const opened = replaceBeforeOpen(lockPath);
    const parsePayload = vi.fn(JSON.parse);
    const pending = policy === "root" ? capability.open("state.lock") : readSidecarLockSnapshot(lockPath, {
      lockRoot: capability, parsePayload, discardObservation: policy === "strict" ? undefined : policy,
    });
    if (policy === "changed") await expect(pending).resolves.toBeNull();
    else await expect(pending).rejects.toMatchObject({ code: "path-mismatch" });
    expect(opened()?.fd).toBe(-1);
    expect(parsePayload).not.toHaveBeenCalled();
    expect(await fs.readFile(lockPath, "utf8")).toBe('{"owner":"replacement"}');
    expect(await fs.readFile(`${lockPath}.old`, "utf8")).toBe('{"owner":"original"}');
    expect((await fs.lstat(`${lockPath}.old`)).nlink).toBe(1);
  },
);

itPosix.each(["root", "ancestor", "symlink-leaf", "directory-leaf", "before-multilink", "opened-multilink", "descriptor-multilink"])(
  "rejects a changed snapshot with %s evidence", async (mutation) => {
    const base = await tempRoot("sidecar-preopen-boundary-");
    const rootDir = path.join(base, "root"), relative = "ancestor/parent/state.lock";
    await fs.mkdir(rootDir);
    const capability = await root(rootDir);
    const lockPath = path.join(capability.rootReal, relative), outside = path.join(base, "outside");
    await fs.writeFile(outside, "sentinel");
    await capability.create(relative, '{"owner":"original"}', { mkdir: true });
    if (mutation === "before-multilink") await fs.link(lockPath, path.join(base, "original-alias"));
    let descriptor: FileHandle | undefined;
    __setFsSafeTestHooksForTest({ async afterPreOpenLstat(candidate) {
      if (candidate !== lockPath) return;
      __setFsSafeTestHooksForTest();
      if (mutation === "root") {
        await fs.rename(rootDir, path.join(base, "old-root"));
        await fs.mkdir(path.dirname(lockPath), { recursive: true });
      } else {
        if (mutation === "ancestor") {
          const ancestor = path.join(rootDir, "ancestor");
          await fs.rename(ancestor, path.join(base, "old-ancestor"));
          await fs.mkdir(ancestor);
          await fs.rename(path.join(base, "old-ancestor/parent"), path.join(ancestor, "parent"));
        }
        await fs.rename(lockPath, `${lockPath}.old`);
      }
      await fs.writeFile(lockPath, '{"owner":"replacement"}', { flag: "wx" });
      if (mutation === "opened-multilink") await fs.link(lockPath, path.join(base, "replacement-alias"));
    }, async afterOpen(candidate, handle) {
      if (candidate !== lockPath) return;
      descriptor = handle;
      if (mutation === "descriptor-multilink") {
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, "stat").mockImplementation(async options =>
          Object.assign(await stat(options), { nlink: options?.bigint ? 2n : 2 }));
      }
      if (mutation === "symlink-leaf" || mutation === "directory-leaf") {
        await fs.unlink(lockPath);
        if (mutation === "symlink-leaf") await fs.symlink(outside, lockPath);
        else await fs.mkdir(lockPath);
      }
    } });
    const parsePayload = vi.fn(JSON.parse);
    await expect(readSidecarLockSnapshot(lockPath, { lockRoot: capability, discardObservation: "changed", parsePayload }))
      .rejects.toMatchObject({ code: "path-mismatch" });
    expect(descriptor?.fd).toBe(-1);
    expect(parsePayload).not.toHaveBeenCalled();
    expect(await fs.readFile(outside, "utf8")).toBe("sentinel");
    if (!mutation.endsWith("-leaf")) expect(await fs.readFile(lockPath, "utf8")).toBe('{"owner":"replacement"}');
  },
);

itPosix("does not discard a pre-open replacement during creator admission", async () => {
  const { capability, target, lockPath } = await rootTarget();
  const manager = createFileLockManager(`preopen-admission:${target}`), create = vi.spyOn(capability, "create");
  replaceBeforeOpen(lockPath);
  await expect(manager.acquire(target, { lockRoot: capability, payload: () => ({ owner: "creator" }), retry: { retries: 0 } }))
    .rejects.toMatchObject({ code: "path-mismatch" });
  expect(create).toHaveBeenCalledTimes(1);
  expect(manager.heldEntries()).toEqual([]);
  await manager.drain();
  expect(JSON.parse(await fs.readFile(`${lockPath}.old`, "utf8"))).toEqual({ owner: "creator" });
  expect(await fs.readFile(lockPath, "utf8")).toBe('{"owner":"replacement"}');
});

itPosix("charges a changed observation to the retry budget without parsing or reclaiming", async () => {
  const { capability, target, lockPath } = await rootTarget();
  await capability.create("state.lock", '{"owner":"original"}');
  const manager = createFileLockManager(`preopen-budget:${target}`);
  const create = vi.spyOn(capability, "create"), parsePayload = vi.fn(JSON.parse), shouldReclaim = vi.fn(() => true);
  replaceBeforeOpen(lockPath);
  await expect(manager.acquire(target, {
    lockRoot: capability, payload: () => ({}), retry: { retries: 0 }, parsePayload, shouldReclaim,
  })).rejects.toMatchObject({ code: "file_lock_timeout" });
  expect(create).toHaveBeenCalledTimes(1);
  expect(parsePayload).not.toHaveBeenCalled();
  expect(shouldReclaim).not.toHaveBeenCalled();
  expect(manager.heldEntries()).toEqual([]);
  await manager.drain();
  expect(await fs.readFile(lockPath, "utf8")).toBe('{"owner":"replacement"}');
});

itPosix.each(["completed", "publishing"] as const)("retries a %s handoff between pre-open lstat and open without adopting the successor", async phase => {
  configureFsSafeNative({ mode: "off" });
  const { capability, target, lockPath } = await rootTarget();
  const ownerManager = createFileLockManager(`preopen-owner:${target}`);
  const successorManager = createFileLockManager(`preopen-successor:${target}`);
  const waiterManager = createFileLockManager(`preopen-waiter:${target}`);
  const options = { lockRoot: capability, retry: { retries: 2, minTimeout: 0, maxTimeout: 0 } };
  const stage = sidecarStagingPath(lockPath);
  const owner = await ownerManager.acquire(target, { ...options, payload: () => ({ owner: "original" }) });
  const retained = await fs.open(lockPath, "r");
  const original = await retained.stat({ bigint: true });
  const parsePayload = vi.fn(JSON.parse), shouldReclaim = vi.fn(() => false);
  let successor: Awaited<ReturnType<typeof successorManager.acquire>> | undefined;
  let waiter: Awaited<ReturnType<typeof waiterManager.acquire>> | undefined;
  let discarded: FileHandle | undefined;
  let freshCreate = false;
  let handoff = false;
  __setFsSafeTestHooksForTest({
    async afterPreOpenLstat(candidate) {
      if (candidate !== lockPath || handoff) return;
      handoff = true;
      __setFsSafeTestHooksForTest();
      await owner.release();
      expect((await retained.stat({ bigint: true })).nlink).toBe(0n);
      successor = await successorManager.acquire(target, { ...options, payload: () => ({ owner: "successor" }) });
      const replacement = await fs.lstat(lockPath, { bigint: true });
      expect([replacement.dev, replacement.ino]).not.toEqual([original.dev, original.ino]);
      const bytes = await fs.readFile(lockPath);
      if (phase === "publishing") await fs.link(lockPath, stage);
      const assertDiscardedAndIntact = async () => {
        expect(discarded?.fd).toBe(-1);
        expect(waiterManager.heldEntries()).toEqual([]);
        expect(parsePayload).not.toHaveBeenCalled();
        expect(shouldReclaim).not.toHaveBeenCalled();
        expect(await fs.readFile(lockPath)).toEqual(bytes);
        const current = await fs.lstat(lockPath, { bigint: true });
        expect([current.dev, current.ino]).toEqual([replacement.dev, replacement.ino]);
        expect(current.nlink).toBe(phase === "publishing" ? 2n : 1n);
        if (phase === "publishing") {
          const staged = await fs.lstat(stage, { bigint: true });
          expect([staged.dev, staged.ino]).toEqual([replacement.dev, replacement.ino]);
          expect(await fs.readFile(stage)).toEqual(bytes);
        }
      };
      const backoff = vi.spyOn(timing, "sleep").mockImplementation(async () => {
        await assertDiscardedAndIntact();
        if (freshCreate) {
          // A fresh exclusive create has now encountered the live publication.
          await fs.unlink(stage);
          await expect(successor!.verifyStillHeld()).resolves.toBe(true);
          await successor!.release();
        }
      });
      const create = capability.create.bind(capability);
      vi.spyOn(capability, "create").mockImplementationOnce(async (...args) => {
        await assertDiscardedAndIntact();
        expect(backoff).toHaveBeenCalledOnce();
        if (phase === "completed") await successor!.release();
        freshCreate = true;
        return await create(...args);
      });
    },
    afterOpen(candidate, handle) {
      if (candidate === lockPath && !discarded) discarded = handle;
    },
  });
  try {
    waiter = await waiterManager.acquire(target, {
      ...options, payload: () => ({ owner: "waiter" }), parsePayload, shouldReclaim,
    });
    expect(handoff).toBe(true);
    expect(freshCreate).toBe(true);
    expect(parsePayload).not.toHaveBeenCalled();
    expect(shouldReclaim).not.toHaveBeenCalled();
    expect(timing.sleep).toHaveBeenCalledTimes(phase === "publishing" ? 2 : 1);
    expect(JSON.parse(await fs.readFile(lockPath, "utf8"))).toEqual({ owner: "waiter" });
    await expect(waiter.verifyStillHeld()).resolves.toBe(true);
  } finally {
    __setFsSafeTestHooksForTest();
    vi.restoreAllMocks();
    await fs.rm(stage, { force: true });
    await waiter?.release();
    await successor?.release();
    await owner.release();
    await retained.close();
    await ownerManager.drain();
    await successorManager.drain();
    await waiterManager.drain();
  }
});

it.each([
  "changed", "publishing", "publishing-completes", "publishing-ancestor", "publishing-other-generation",
  "publishing-root", "publishing-unlinked",
  "unlinked", "root", "still-linked",
] as const)(
  "keeps a publication handoff within %s observation authority",
  async (policy) => {
    configureFsSafeNative({ mode: "off" });
    const capability = await root(await tempRoot("sidecar-publication-handoff-"));
    const relative = policy === "publishing-ancestor" ? "ancestor/parent/state.lock" : "state.lock";
    const lockPath = path.join(capability.rootReal, relative);
    const stage = policy.startsWith("publishing") ? sidecarStagingPath(lockPath) : `${lockPath}.stage`;
    const displaced = `${lockPath}.old`;
    await capability.create(relative, '{"owner":"original"}', { mkdir: true });
    let descriptor: FileHandle | undefined;
    let sampledPublication = false;
    const samplePublication = (observed: { nlink: number | bigint }, bigint?: boolean) => {
      if (!bigint || sampledPublication) return;
      sampledPublication = true;
      expect(observed.nlink).toBe(2n);
      // Either finish publication before fresh verification or retain the
      // second link to test the separate publication-recognition requirement.
      if (policy !== "still-linked" && !policy.startsWith("publishing")) fsSync.unlinkSync(stage);
    };
    const fstat = fsSync.fstatSync.bind(fsSync);
    vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
      const observed = fstat(fd, options);
      if (fd === descriptor?.fd) samplePublication(observed, options?.bigint);
      return observed;
    });
    const resolve = capability.resolve.bind(capability);
    let finished = false;
    vi.spyOn(capability, "resolve").mockImplementation(async (...args) => {
      if (policy === "publishing-completes" && sampledPublication && !finished) {
        finished = true;
        fsSync.unlinkSync(stage);
      }
      if (policy === "publishing-other-generation" && sampledPublication && !finished) {
        finished = true;
        fsSync.renameSync(lockPath, `${lockPath}.opened`);
        fsSync.writeFileSync(lockPath, '{"owner":"third"}', { flag: "wx" });
        fsSync.linkSync(lockPath, sidecarStagingPath(lockPath));
      }
      return resolve(...args);
    });
    if (policy === "publishing-ancestor") {
      const stat = capability.stat.bind(capability);
      vi.spyOn(capability, "stat").mockImplementationOnce(async (...args) => {
        const observed = await stat(...args), ancestor = path.join(capability.rootReal, "ancestor");
        await fs.rename(ancestor, `${ancestor}.old`);
        await fs.mkdir(ancestor);
        await fs.rename(path.join(`${ancestor}.old`, "parent"), path.join(ancestor, "parent"));
        finished = true;
        return observed;
      });
    }
    __setFsSafeTestHooksForTest({
      async afterPreOpenLstat(candidate) {
        if (candidate !== lockPath) return;
        __setFsSafeTestHooksForTest();
        await fs.rename(lockPath, displaced);
        await fs.writeFile(lockPath, '{"owner":"successor"}', { flag: "wx" });
        await fs.link(lockPath, stage);
      },
      afterOpen(openedPath, handle) {
        if (openedPath !== lockPath) return;
        descriptor = handle;
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, "stat").mockImplementation(async options => {
          const observed = await stat(options);
          samplePublication(observed, options?.bigint);
          return observed;
        });
      },
    });
    const parsePayload = vi.fn(JSON.parse);
    const pending = policy === "root" || policy === "publishing-root" ? capability.open(relative) : readSidecarLockSnapshot(lockPath, {
      lockRoot: capability, parsePayload,
      discardObservation: policy === "unlinked" || policy === "publishing-unlinked" ? "unlinked" : "changed",
    });
    if (["changed", "publishing", "publishing-completes"].includes(policy)) await expect(pending).resolves.toBeNull();
    else await expect(pending).rejects.toMatchObject({ code: "path-mismatch" });
    expect(sampledPublication).toBe(true);
    expect(descriptor?.fd).toBe(-1);
    expect(parsePayload).not.toHaveBeenCalled();
    expect(await fs.readFile(lockPath, "utf8")).toBe(policy === "publishing-other-generation" ? '{"owner":"third"}' : '{"owner":"successor"}');
    expect(await fs.readFile(displaced, "utf8")).toBe('{"owner":"original"}');
    if (["publishing-completes", "publishing-ancestor", "publishing-other-generation"].includes(policy)) expect(finished).toBe(true);
  },
);

it.each(["unlinked", "changed"] as const)(
  "discards a lost read during recognized successor publication (%s)",
  async discardObservation => {
    await checkPublicationProbe(discardObservation, true);
  },
);

it("keeps an unrecognized hardlink terminal during a lost-read probe", async () => {
  await checkPublicationProbe("changed", false);
});

async function checkPublicationProbe(discardObservation: "unlinked" | "changed", recognized: boolean) {
  configureFsSafeNative({ mode: "off" });
  const capability = await root(await tempRoot("sidecar-publication-probe-"));
  const relative = "state.lock", lockPath = path.join(capability.rootReal, relative);
  const stage = recognized ? sidecarStagingPath(lockPath) : `${lockPath}.unrecognized`;
  const outside = path.join(path.dirname(capability.rootReal), "deleted.lock");
  await capability.create(relative, '{"owner":"original"}');
  let armed = false, injected = false;
  let descriptor: FileHandle | undefined;
  const realpath = realpathSync.native;
  vi.spyOn(realpathSync, "native").mockImplementation(candidate => {
    if (candidate === lockPath && armed) {
      armed = false;
      injected = true;
      fsSync.unlinkSync(lockPath);
      expect(fsSync.fstatSync(descriptor!.fd, { bigint: true }).nlink).toBe(0n);
      fsSync.writeFileSync(lockPath, '{"owner":"successor"}', { flag: "wx" });
      fsSync.linkSync(lockPath, stage);
      // Windows may resolve the deleted-but-open record outside its old Root.
      return outside;
    }
    return realpath(candidate);
  });
  const realpathAsync = realpathOwner.realpathNative;
  vi.spyOn(realpathOwner, "realpathNative").mockImplementation(async candidate =>
    candidate === lockPath && armed ? realpathSync.native(candidate) : await realpathAsync(candidate));
  __setFsSafeTestHooksForTest({ beforeRootReadFinalFence(candidate, handle) {
    if (candidate !== lockPath) return;
    descriptor = handle;
    armed = true;
    __setFsSafeTestHooksForTest();
  } });
  const parsePayload = vi.fn(JSON.parse);
  const pending = readSidecarLockSnapshot(lockPath, { lockRoot: capability, discardObservation, parsePayload });
  if (recognized) await expect(pending).resolves.toBeNull();
  else await expect(pending).rejects.toMatchObject({ code: "outside-workspace" });
  expect(injected).toBe(true);
  expect(descriptor?.fd).toBe(-1);
  expect(parsePayload).not.toHaveBeenCalled();
  expect(fsSync.readFileSync(lockPath, "utf8")).toBe('{"owner":"successor"}');
  expect(fsSync.lstatSync(lockPath).nlink).toBe(2);
  expect(fsSync.readFileSync(stage, "utf8")).toBe('{"owner":"successor"}');
}
