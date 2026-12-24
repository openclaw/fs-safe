import { routeDarwinFlushToNode } from "./helpers/darwin-flush.js";
import fsSync, { type BigIntStats, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileStoreSync } from "../src/store.js";
import * as durability from "../src/directory-durability.js";
import { itPosix, useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
});

const cases: readonly { name: string; opaque: boolean; replacement?: string; reopenFails?: boolean }[] = [
  { name: "rounded inode replacement", opaque: false, replacement: "substitute" },
  { name: "opaque replacement", opaque: true, replacement: "substitute" },
  { name: "opaque same-byte replacement", opaque: true, replacement: "payload" },
  { name: "unchanged opaque path", opaque: true, replacement: undefined },
  { name: "opaque path that cannot be verified", opaque: true, reopenFails: true },
];

function projected<T extends Stats | BigIntStats>(stat: T, ino: bigint, opaque = false): T {
  const dev = opaque ? 0n : 17n;
  const inode = opaque ? 0n : ino;
  return Object.assign(Object.create(stat), {
    dev: typeof stat.dev === "bigint" ? dev : Number(dev),
    ino: typeof stat.ino === "bigint" ? inode : Number(inode),
  });
}

describe.each([false, true])("sync store exact publication identity (private=%s)", privateMode => {
  it.each(cases)("handles $name without accepting a different file", async ({ opaque, replacement, reopenFails }) => {
    const directory = await tempRoot("fs-safe-sync-store-exact-");
    const target = path.join(directory, "target");
    const published = path.join(directory, "published");
    const sourceInode = 9007199254740992n;
    expect(Number(sourceInode)).toBe(Number(sourceInode + 1n));
    Object.defineProperty(process, "platform", { value: "win32" });
    const fstat = fsSync.fstatSync.bind(fsSync);
    const lstat = fsSync.lstatSync.bind(fsSync);
    const rename = fsSync.renameSync.bind(fsSync);
    const open = fsSync.openSync.bind(fsSync);
    const verificationError = Object.assign(new Error("verification open denied"), { code: "EACCES" });
    let actualSourceInode: bigint | undefined;
    let publicationReached = false;
    // Only file identities are projected; all writes, renames, handles, and directory guards are real.
    vi.spyOn(fsSync, "fstatSync").mockImplementation((...args) => {
      const stat = fstat(...args);
      if (!stat.isFile()) return stat;
      const exact = fstat(args[0], { bigint: true });
      actualSourceInode ??= exact.ino;
      return projected(stat, exact.ino === actualSourceInode ? sourceInode : sourceInode + 1n);
    });
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stat = lstat(...args)!;
      if (!stat.isFile()) return stat;
      const exact = lstat(args[0], { bigint: true });
      return projected(stat, exact.ino === actualSourceInode ? sourceInode : sourceInode + 1n,
        opaque && publicationReached && args[0] === target);
    });
    vi.spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (to !== target) return;
      if (replacement !== undefined) {
        rename(target, published);
        fsSync.writeFileSync(target, replacement);
      }
      publicationReached = true;
    });
    vi.spyOn(fsSync, "openSync").mockImplementation((filePath, flags, mode) => {
      if (reopenFails && publicationReached && filePath === target) throw verificationError;
      return open(filePath, flags, mode);
    });
    const readFile = vi.spyOn(fsSync, "readFileSync");
    const read = vi.spyOn(fsSync, "readSync");
    const write = () => fileStoreSync({ rootDir: directory, private: privateMode, durable: false })
      .write("target", "payload");
    if (reopenFails) expect(write).toThrow(expect.objectContaining({ code: "path-mismatch", cause: verificationError }));
    else if (replacement === undefined) expect(write()).toBe(target);
    else expect(write).toThrow(expect.objectContaining({ code: "path-mismatch" }));
    expect(publicationReached).toBe(true);
    expect(readFile).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await fs.readFile(target, "utf8")).toBe(replacement ?? "payload");
    if (replacement !== undefined) expect(await fs.readFile(published, "utf8")).toBe("payload");
  });

  it.each([0o000, 0o200])("retains its write-only descriptor through publication with mode %s", async mode => {
    const directory = await tempRoot("fs-safe-sync-store-retained-");
    const target = path.join(directory, "target");
    const open = fsSync.openSync.bind(fsSync);
    const fstat = fsSync.fstatSync.bind(fsSync);
    const rename = fsSync.renameSync.bind(fsSync);
    let descriptor: number | undefined;
    let retainedAtPublication = false;
    vi.spyOn(fsSync, "openSync").mockImplementation((filePath, flags, fileMode) => {
      const fd = open(filePath, flags, fileMode);
      if (String(filePath).endsWith(".tmp")) {
        expect(flags).toBe("wx");
        descriptor = fd;
      }
      return fd;
    });
    vi.spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (to === target) {
        try { retainedAtPublication = fstat(descriptor!).isFile(); }
        catch { retainedAtPublication = false; }
      }
    });
    const readFile = vi.spyOn(fsSync, "readFileSync");
    const read = vi.spyOn(fsSync, "readSync");
    expect(fileStoreSync({ rootDir: directory, private: privateMode, durable: false, mode })
      .write("target", "payload")).toBe(target);
    expect(retainedAtPublication).toBe(true);
    expect(() => fstat(descriptor!)).toThrow(expect.objectContaining({ code: "EBADF" }));
    expect(readFile).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    if (process.platform !== "win32") expect((await fs.stat(target)).mode & 0o777).toBe(mode);
    await fs.chmod(target, 0o600);
    expect(await fs.readFile(target, "utf8")).toBe("payload");
  });
});

async function wideDirectoryFixture() {
  const rootDir = await tempRoot("fs-safe-sync-store-durability-identity-");
  const parent = path.join(rootDir, "parent");
  const replacement = path.join(rootDir, "replacement");
  await fs.mkdir(parent, { mode: 0o700 });
  await fs.mkdir(replacement, { mode: 0o700 });
  const originalInode = (1n << 56n) + 1n;
  const replacementInode = originalInode + 2n;
  const inodes = new Map<string, bigint>();
  let parentIdentityKey = "";
  for (const [directory, inode] of [
    [rootDir, originalInode + 16n],
    [parent, originalInode],
    [replacement, replacementInode],
  ] as const) {
    const actual = await fs.lstat(directory, { bigint: true });
    const identityKey = `${actual.dev}:${actual.ino}`;
    inodes.set(identityKey, inode);
    if (directory === parent) parentIdentityKey = identityKey;
  }
  const project = <T extends Stats | BigIntStats>(stat: T, exact: BigIntStats): T => {
    const inode = inodes.get(`${exact.dev}:${exact.ino}`);
    return inode === undefined ? stat : Object.assign(Object.create(stat), {
      ino: typeof stat.ino === "bigint" ? inode : Number(inode),
    });
  };
  const lstat = fsSync.lstatSync.bind(fsSync);
  const fstat = fsSync.fstatSync.bind(fsSync);
  let numericDirectoryReads = 0;
  // Keep actual filesystem operations and descriptors; only directory IDs are widened.
  vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
    const stat = lstat(...args)!;
    if (!stat.isDirectory()) return stat;
    if (typeof stat.ino === "number") numericDirectoryReads += 1;
    return project(stat, lstat(args[0], { bigint: true }));
  });
  vi.spyOn(fsSync, "fstatSync").mockImplementation((...args) => {
    const stat = fstat(...args);
    return stat.isDirectory() ? project(stat, fstat(args[0], { bigint: true })) : stat;
  });
  return {
    rootDir, parent, replacement, originalInode, replacementInode,
    target: path.join(parent, "value"),
    numericDirectoryReads: () => numericDirectoryReads,
    projectParentDrift: () => { inodes.set(parentIdentityKey, replacementInode); },
  };
}

describe.each([false, true])("sync store exact durability identity (private=%s)", privateMode => {
  it.each([false, true])("writes through wide directory identities with durable=%s", async durable => {
    const fixture = await wideDirectoryFixture();
    const sync = vi.spyOn(durability, "syncDirectoryDescriptorSync");
    routeDarwinFlushToNode();
    const fsync = vi.spyOn(fsSync, "fsyncSync");
    const store = fileStoreSync({ rootDir: fixture.rootDir, private: privateMode, durable });

    for (const content of ["first", "replacement"]) {
      expect(store.write("parent/value", content)).toBe(fixture.target);
      expect(await fs.readFile(fixture.target, "utf8")).toBe(content);
      expect(await fs.readdir(fixture.parent)).toEqual(["value"]);
    }
    expect(sync).toHaveBeenCalledTimes(durable ? 2 : 0);
    expect(fsync.mock.calls.length > 0).toBe(durable);
    expect(fixture.numericDirectoryReads()).toBe(0);
    if (durable) {
      const receipt = sync.mock.calls[0]![0] as durability.DirectoryReceipt;
      expect(receipt.identity).toBeInstanceOf(fsSync.Stats);
      expect(receipt.identity.ino).toBe(Number(fixture.originalInode));
      expect(receipt.identity.isDirectory()).toBe(true);
      expect(typeof receipt.identity.mode).toBe("number");
      expect(receipt.identity.mtime).toBeInstanceOf(Date);
      expect(sync.mock.calls[0]![1]).toEqual({ label: "store parent" });
    }
  });

  itPosix("rejects a colliding physical replacement at directory sync without readmitting it", async () => {
    const fixture = await wideDirectoryFixture();
    const moved = path.join(fixture.rootDir, "admitted-parent");
    const sync = durability.syncDirectoryDescriptorSync;
    let reachedSync = false;
    const open = vi.spyOn(fsSync, "openSync");
    expect(Number(fixture.originalInode)).toBe(Number(fixture.replacementInode));
    vi.spyOn(durability, "syncDirectoryDescriptorSync").mockImplementation((directory, options, flush) => {
      fsSync.renameSync(fixture.parent, moved);
      fsSync.renameSync(fixture.replacement, fixture.parent);
      reachedSync = true;
      open.mockClear();
      return sync(directory, options, flush);
    });

    expect(() => fileStoreSync({ rootDir: fixture.rootDir, private: privateMode })
      .write("parent/value", "published before swap"))
      .toThrow(expect.objectContaining({ code: "path-mismatch" }));
    expect(reachedSync).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(await fs.readdir(fixture.parent)).toEqual([]);
    expect(await fs.readFile(path.join(moved, "value"), "utf8")).toBe("published before swap");
    expect(await fs.readdir(moved)).toEqual(["value"]);
  });

  it("rejects projected Windows identity drift at directory sync without reopening or flushing", async () => {
    const fixture = await wideDirectoryFixture();
    const sync = durability.syncDirectoryDescriptorSync;
    const open = vi.spyOn(fsSync, "openSync");
    const fsync = vi.spyOn(fsSync, "fsyncSync");
    let reachedSync = false;
    expect(Number(fixture.originalInode)).toBe(Number(fixture.replacementInode));
    vi.spyOn(durability, "syncDirectoryDescriptorSync").mockImplementation((directory, options, flush) => {
      // Windows cannot rename this parent while its descendant writer is open.
      // Change only the exact observation at the same post-publication boundary.
      fixture.projectParentDrift();
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      expect(fsSync.lstatSync(fixture.parent, { bigint: true }).ino).toBe(fixture.replacementInode);
      reachedSync = true;
      open.mockClear();
      fsync.mockClear();
      return sync(directory, options, flush);
    });

    expect(() => fileStoreSync({ rootDir: fixture.rootDir, private: privateMode })
      .write("parent/value", "published before identity drift"))
      .toThrow(expect.objectContaining({ code: "path-mismatch" }));
    expect(reachedSync).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(fsync).not.toHaveBeenCalled();
    expect(await fs.readFile(fixture.target, "utf8")).toBe("published before identity drift");
    expect(await fs.readdir(fixture.parent)).toEqual(["value"]);
    expect(await fs.readdir(fixture.replacement)).toEqual([]);
  });
});
