import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireFileLockSync } from "../src/file-lock.js";
import { root } from "../src/root.js";
import { serializeSidecarLockPayload } from "../src/sidecar-lock-reclaim.js";
import { ROOT_SYNC_CLEANUP_HANDLER_KEY } from "./helpers/root-sync-registration-fixture.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
});

function settleIntentionallyFailedRelease(owner: ReturnType<typeof acquireFileLockSync>): void {
  const cleanup = Reflect.get(globalThis, ROOT_SYNC_CLEANUP_HANDLER_KEY) as (() => void) | undefined;
  if (!cleanup) throw new Error("expected synchronous Root lock cleanup handler");
  cleanup();
  owner.release();
}

async function acquireOriginal(directory: string, target = path.join(directory, "state.json")) {
  return acquireFileLockSync(target, {
    lockRoot: await root(directory),
    payload: () => ({ owner: "original" }),
  });
}

function publishOnUnlink(lockPath: string, once = false) {
  const raw = serializeSidecarLockPayload({ owner: "successor" }).raw;
  const unlink = fs.unlinkSync.bind(fs);
  let published = false;
  const remove = vi.spyOn(fs, "unlinkSync").mockImplementation((candidate) => {
    unlink(candidate);
    if (once && published) return;
    fs.writeFileSync(lockPath, raw, { flag: "wx", mode: 0o600 });
    published = true;
  });
  return { raw, remove, get published() { return published; } };
}

describe("synchronous Root-backed file-lock lifecycle", () => {
  it("preserves a distinct successor published immediately after owned removal", async () => {
    const directory = await tempRoot("fs-safe-sync-root-release-successor-");
    const owner = await acquireOriginal(directory);
    const successor = publishOnUnlink(owner.lockPath, true);
    try {
      owner.release();
      expect(successor.published).toBe(true);
      expect(fs.readFileSync(owner.lockPath, "utf8")).toBe(successor.raw);
      expect(owner.verifyStillHeld()).toBe(false);
      owner.release();
      expect(fs.readFileSync(owner.lockPath, "utf8")).toBe(successor.raw);
    } finally {
      successor.remove.mockRestore();
      if (fs.existsSync(owner.lockPath)) fs.unlinkSync(owner.lockPath);
      owner.release();
    }
  });

  it("rejects an unresolved Windows successor identity after owned removal", async () => {
    const directory = await tempRoot("fs-safe-sync-root-release-unknown-successor-");
    const owner = await acquireOriginal(directory);
    const realLstat = fs.lstatSync.bind(fs);
    let unknownObservations = 0;
    const successor = publishOnUnlink(owner.lockPath);
    Object.defineProperty(process, "platform", { value: "win32" });
    const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      const stat = realLstat(...args);
      if (!stat || !successor.published || String(args[0]) !== owner.lockPath || !args[1]?.bigint) return stat;
      unknownObservations++;
      return Object.assign(Object.create(stat), { dev: 0n, ino: 0n });
    }) as typeof fs.lstatSync);
    try {
      expect(() => owner.release()).toThrow(expect.objectContaining({ code: "path-mismatch" }));
      expect(unknownObservations).toBe(2);
      expect(fs.readFileSync(owner.lockPath, "utf8")).toBe(successor.raw);
    } finally {
      lstat.mockRestore();
      successor.remove.mockRestore();
      Object.defineProperty(process, "platform", platform);
      settleIntentionallyFailedRelease(owner);
      if (fs.existsSync(owner.lockPath)) fs.unlinkSync(owner.lockPath);
    }
  });

  it("rejects an unverifiable same-identity successor snapshot", async () => {
    const directory = await tempRoot("fs-safe-sync-root-release-ambiguous-successor-");
    const owner = await acquireOriginal(directory);
    const ownedIdentity = fs.lstatSync(owner.lockPath, { bigint: true });
    const realLstat = fs.lstatSync.bind(fs);
    const realFstat = fs.fstatSync.bind(fs);
    let descriptorMismatchObserved = false;
    const successor = publishOnUnlink(owner.lockPath);
    const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      const stat = realLstat(...args);
      if (!stat || !successor.published || String(args[0]) !== owner.lockPath || !args[1]?.bigint) return stat;
      return Object.assign(Object.create(stat), { dev: ownedIdentity.dev, ino: ownedIdentity.ino });
    }) as typeof fs.lstatSync);
    const fstat = vi.spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      const stat = realFstat(...args);
      if (!successor.published || !args[1]?.bigint || !stat.isFile()) return stat;
      descriptorMismatchObserved = true;
      return Object.assign(Object.create(stat), { dev: ownedIdentity.dev, ino: ownedIdentity.ino + 1n });
    }) as typeof fs.fstatSync);
    try {
      expect(() => owner.release()).toThrow(expect.objectContaining({ code: "path-mismatch" }));
      expect(descriptorMismatchObserved).toBe(true);
      expect(fs.readFileSync(owner.lockPath, "utf8")).toBe(successor.raw);
    } finally {
      fstat.mockRestore();
      lstat.mockRestore();
      successor.remove.mockRestore();
      settleIntentionallyFailedRelease(owner);
      if (fs.existsSync(owner.lockPath)) fs.unlinkSync(owner.lockPath);
    }
  });

  it("rejects a successor snapshot admitted through a replaced nested parent", async () => {
    const directory = await tempRoot("fs-safe-sync-root-release-parent-swap-");
    const nested = path.join(directory, "nested");
    const moved = path.join(directory, "moved");
    fs.mkdirSync(nested);
    const owner = await acquireOriginal(directory, path.join(nested, "state.json"));
    const ownedIdentity = fs.lstatSync(owner.lockPath, { bigint: true });
    const replacementRaw = serializeSidecarLockPayload({ owner: "replacement-parent" }).raw;
    const realLstat = fs.lstatSync.bind(fs);
    let lockObservations = 0;
    let parentSwapped = false;
    const successor = publishOnUnlink(owner.lockPath);
    const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      const stat = realLstat(...args);
      if (!stat || !successor.published || String(args[0]) !== owner.lockPath || !args[1]?.bigint) return stat;
      lockObservations++;
      if (lockObservations === 1) {
        return Object.assign(Object.create(stat), { dev: ownedIdentity.dev, ino: ownedIdentity.ino });
      }
      if (lockObservations === 2) {
        fs.renameSync(nested, moved);
        fs.mkdirSync(nested);
        fs.writeFileSync(owner.lockPath, replacementRaw, { flag: "wx", mode: 0o600 });
        parentSwapped = true;
        return realLstat(...args);
      }
      return stat;
    }) as typeof fs.lstatSync);
    try {
      expect(() => owner.release()).toThrow(expect.objectContaining({ code: "path-mismatch" }));
      expect(parentSwapped).toBe(true);
      expect(lockObservations).toBe(3);
      expect(fs.readFileSync(path.join(moved, path.basename(owner.lockPath)), "utf8")).toBe(successor.raw);
      expect(fs.readFileSync(owner.lockPath, "utf8")).toBe(replacementRaw);
    } finally {
      lstat.mockRestore();
      successor.remove.mockRestore();
      settleIntentionallyFailedRelease(owner);
      if (fs.existsSync(nested)) fs.rmSync(nested, { recursive: true });
      if (fs.existsSync(moved)) fs.renameSync(moved, nested);
      if (fs.existsSync(owner.lockPath)) fs.unlinkSync(owner.lockPath);
    }
  });
});

it.each(["missing", "directory", "io"] as const)(
  "retains release failure and permits retry after an unlink %s race",
  async fault => {
    const directory = await tempRoot("fs-safe-root-unlink-");
    const owner = await acquireOriginal(directory, path.join(directory, "state"));
    const saved = `${owner.lockPath}.saved`;
    const unlink = fs.unlinkSync.bind(fs);
    const failure = Object.assign(new Error("unlink failed"), { code: "EIO" });
    const remove = vi.spyOn(fs, "unlinkSync").mockImplementationOnce(name => {
      expect(String(name)).toBe(owner.lockPath);
      if (fault === "io") throw failure;
      fs.renameSync(owner.lockPath, saved);
      if (fault === "directory") fs.mkdirSync(owner.lockPath);
      unlink(name);
    });
    try {
      if (fault === "io") expect(() => owner.release()).toThrow(failure);
      else expect(() => owner.release()).toThrow();
      expect(remove).toHaveBeenCalledOnce();
      if (fault === "directory") {
        expect(fs.lstatSync(owner.lockPath).isDirectory()).toBe(true);
        fs.rmdirSync(owner.lockPath);
      }
      if (fault !== "io") fs.renameSync(saved, owner.lockPath);
      remove.mockRestore();
      expect(owner.verifyStillHeld()).toBe(true);
      owner.release();
      expect(fs.existsSync(owner.lockPath)).toBe(false);
    } finally {
      remove.mockRestore();
      owner.release();
    }
  },
);
