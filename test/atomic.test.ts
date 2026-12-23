import fsSync from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { expectFsSafeError, expectFsSafeErrorSync } from "./helpers/security.js";
import { bindHandle } from "./helpers/file-handle-proxy.js";
import { deferred } from "./helpers/deferred.js";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import {
  replaceFileAtomic,
  replaceFileAtomicSync,
} from "../src/atomic.js";
import {
  __cleanupRegisteredTempPathsForTest,
  __cleanupRegisteredTempPathForTest,
  registerTempPathForExit,
} from "../src/temp-cleanup.js";

const { tempRoot } = useTempDirs();

const restoreOptions = {
  content: "replacement",
  copyFallbackOnPermissionError: true,
  copyFallbackRestore: "restore-original",
  maxRestoreBytes: 1024,
} as const;

function renameDenied(): never {
  throw Object.assign(new Error("rename denied"), { code: "EPERM" });
}

const deniedPromises = { ...fs, rename: async () => renameDenied() };

describe("atomic helpers", () => {
  it("replaces a file through a sibling temp path", async () => {
    const root = await tempRoot("fs-safe-atomic-");
    const filePath = path.join(root, "nested", "state.txt");
    let observedTempPath: string | undefined;

    const result = await replaceFileAtomic({
      filePath,
      content: "new",
      syncTempFile: true,
      syncParentDir: true,
      beforeRename: async ({ tempPath }) => {
        observedTempPath = tempPath;
        await expect(fs.readFile(tempPath, "utf8")).resolves.toBe("new");
      },
    });

    expect(result).toEqual({ method: "rename" });
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("new");
    await expect(fs.stat(observedTempPath ?? "")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes concurrent replacements for the same target", async () => {
    const root = await tempRoot("fs-safe-atomic-queue-");
    const filePath = path.join(root, "state.txt");
    const events: string[] = [];
    const entered = deferred();
    const releaseFirst = deferred();

    const first = replaceFileAtomic({
      filePath,
      content: "first",
      beforeRename: async () => {
        events.push("first-before");
        entered.resolve();
        await releaseFirst.promise;
        events.push("first-release");
      },
    });
    await entered.promise;

    const second = replaceFileAtomic({
      filePath,
      content: "second",
      beforeRename: async () => {
        events.push("second-before");
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(["first-before"]);

    releaseFirst.resolve();
    await Promise.all([first, second]);

    expect(events).toEqual(["first-before", "first-release", "second-before"]);
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("second");
  });

  it("registers temp paths for best-effort exit cleanup", async () => {
    const root = await tempRoot("fs-safe-temp-cleanup-");
    const tempPath = path.join(root, "leftover.tmp");
    await fs.writeFile(tempPath, "temp", "utf8");
    const identity = await fs.lstat(tempPath, { bigint: true });
    const lstat = vi.spyOn(fsSync, "lstatSync");
    const unregister = registerTempPathForExit(tempPath, { identity });

    try {
      __cleanupRegisteredTempPathForTest(tempPath);
      expect(lstat).toHaveBeenCalledWith(tempPath, { bigint: true });
      await expect(fs.access(tempPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      lstat.mockRestore();
      unregister();
    }
  });

  it("cleans registered temp directories and ignores missing entries", async () => {
    const root = await tempRoot("fs-safe-temp-cleanup-dir-");
    const tempDir = path.join(root, "leftover");
    await fs.mkdir(tempDir);
    await fs.writeFile(path.join(tempDir, "file.txt"), "temp", "utf8");
    const identity = await fs.lstat(tempDir, { bigint: true });
    registerTempPathForExit(tempDir, { recursive: true, identity });
    registerTempPathForExit(path.join(root, "missing.tmp"));

    __cleanupRegisteredTempPathsForTest();

    await expect(fs.access(tempDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves registered temp paths when Windows identity is unknown", async () => {
    const root = await tempRoot("fs-safe-temp-cleanup-unknown-");
    const tempPath = path.join(root, "leftover.tmp");
    await fs.writeFile(tempPath, "replacement", "utf8");
    const identity = await fs.lstat(tempPath);
    registerTempPathForExit(tempPath, {
      identity: { dev: identity.dev, ino: 0 },
    });
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    try {
      __cleanupRegisteredTempPathForTest(tempPath);
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor!);
    }

    await expect(fs.readFile(tempPath, "utf8")).resolves.toBe("replacement");
  });

  it("uses the permission-error copy fallback when requested", async () => {
    const root = await tempRoot("fs-safe-atomic-");
    const filePath = path.join(root, "state.txt");
    await fs.writeFile(filePath, "old", "utf8");

    const result = await replaceFileAtomic({
      filePath,
      content: "new",
      copyFallbackOnPermissionError: true,
      fileSystem: { promises: deniedPromises },
    });

    expect(result).toEqual({ method: "copy-fallback" });
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("new");
  });

  itPosix("rejects a hardlinked destination from its pinned descriptor", async () => {
    const root = await tempRoot("fs-safe-atomic-hardlink-");
    const filePath = path.join(root, "state.txt");
    const otherPath = path.join(root, "other.txt");
    await fs.writeFile(filePath, "old", "utf8");
    await fs.link(filePath, otherPath);

    await expectFsSafeError(replaceFileAtomic({
        filePath,
        content: "new",
        destinationHardlinks: "reject",
        fileSystem: {
          promises: {
            ...fs,
            lstat: (async (candidate, options) => {
              const stat = await fs.lstat(candidate, options);
              return candidate === filePath
                ? new Proxy(stat, { get: (target, property) => property === "nlink" ? 1 : Reflect.get(target, property) })
                : stat;
            }) as typeof fs.lstat,
          },
        },
      }), "hardlink");

    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("old");
    await expect(fs.readFile(otherPath, "utf8")).resolves.toBe("old");
  });

  itPosix("rejects a hardlinked destination in the synchronous variant", async () => {
    const root = await tempRoot("fs-safe-atomic-hardlink-sync-");
    const filePath = path.join(root, "state.txt");
    const otherPath = path.join(root, "other.txt");
    await fs.writeFile(filePath, "old", "utf8");
    await fs.link(filePath, otherPath);

    expectFsSafeErrorSync(() =>
      replaceFileAtomicSync({
        filePath,
        content: "new",
        destinationHardlinks: "reject",
      }), "hardlink");
    expect(fsSync.readFileSync(filePath, "utf8")).toBe("old");
    expect(fsSync.readFileSync(otherPath, "utf8")).toBe("old");
  });

  it.each(["restored", "restore-failed"] as const)(
    "handles a torn copy-fallback write (%s)", async (cleanup) => {
      const root = await tempRoot("fs-safe-atomic-restore-");
      const filePath = path.join(root, "state.txt");
      await fs.writeFile(filePath, "original");
      let writes = 0;
      let syncs = 0;
      const open: typeof fs.open = async (candidate, flags, mode) => {
        const handle = await fs.open(candidate, flags, mode);
        if (candidate !== filePath || typeof flags !== "number" || !(flags & fsSync.constants.O_RDWR)) {
          return handle;
        }
        return bindHandle(handle, {
          write: (async (buffer: Buffer, offset: number, length: number, position: number) => {
            if (++writes === 1 || cleanup === "restore-failed") {
              await handle.write(buffer, offset, writes === 1 ? 2 : 1, position);
              throw Object.assign(new Error(writes === 1 ? "write failed" : "restore failed"), { code: "EIO" });
            }
            return handle.write(buffer, offset, length, position);
          }) as FileHandle["write"],
          async sync() {
            syncs++;
            await handle.sync();
          },
        });
      };

      await expect(replaceFileAtomic({
        ...restoreOptions, filePath, fileSystem: { promises: { ...deniedPromises, open } },
      })).rejects.toMatchObject({
        code: "helper-failed",
        details: { cleanup },
        ...(cleanup === "restore-failed" ? { cause: expect.any(AggregateError) } : {}),
      });
      if (cleanup === "restored") {
        expect(syncs).toBe(1);
        await expect(fs.readFile(filePath, "utf8")).resolves.toBe("original");
      }
    },
  );

  it("refuses an oversized restore snapshot before modifying the destination", async () => {
    const root = await tempRoot("fs-safe-atomic-restore-limit-");
    const filePath = path.join(root, "state.txt");
    await fs.writeFile(filePath, "original");
    await expectFsSafeError(replaceFileAtomic({
      ...restoreOptions, filePath, content: "new", maxRestoreBytes: 3,
      fileSystem: { promises: deniedPromises },
    }), "too-large");
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("original");
  });

  it("restores a torn synchronous copy-fallback write through the pinned fd", async () => {
    const root = await tempRoot("fs-safe-atomic-restore-sync-");
    const filePath = path.join(root, "state.txt");
    await fs.writeFile(filePath, "original", "utf8");
    let destinationFd: number | undefined;
    let writes = 0;
    const fileSystem = {
      ...fsSync,
      renameSync: renameDenied,
      openSync: ((candidate: fsSync.PathLike, flags: fsSync.OpenMode, mode?: fsSync.Mode) => {
        const fd = fsSync.openSync(candidate, flags, mode);
        if (candidate === filePath && typeof flags === "number" && (flags & fsSync.constants.O_RDWR)) {
          destinationFd = fd;
        }
        return fd;
      }) as typeof fsSync.openSync,
      writeSync: ((fd: number, buffer: Uint8Array, offset: number, length: number, position: number) => {
        if (fd === destinationFd) {
          writes += 1;
          if (writes === 1) {
            fsSync.writeSync(fd, buffer, offset, 2, position);
            throw Object.assign(new Error("simulated torn write"), { code: "EIO" });
          }
        }
        return fsSync.writeSync(fd, buffer, offset, length, position);
      }) as typeof fsSync.writeSync,
    };

    expect(() =>
      replaceFileAtomicSync({
        ...restoreOptions, filePath, fileSystem,
      }),
    ).toThrow(expect.objectContaining({
      code: "helper-failed",
      details: { cleanup: "restored" },
    }));
    expect(fsSync.readFileSync(filePath, "utf8")).toBe("original");
  });

  itPosix.each(["async", "sync"] as const)("does not %s-copy fallback through destination symlinks", async (mode) => {
    const root = await tempRoot(`fs-safe-atomic-link-${mode}-`);
    const filePath = path.join(root, "state.txt");
    const outsidePath = path.join(root, "outside.txt");
    await fs.writeFile(outsidePath, "outside", "utf8");
    await fs.symlink(outsidePath, filePath);
    const options = { ...restoreOptions, filePath, content: "new" };
    const message = "Refusing copy fallback through symlink destination";
    if (mode === "async") {
      await expect(replaceFileAtomic({
        ...options,
        fileSystem: { promises: deniedPromises },
      })).rejects.toThrow(message);
    } else {
      expect(() => replaceFileAtomicSync({
        ...options,
        fileSystem: { ...fsSync, renameSync: renameDenied },
      })).toThrow(message);
    }

    await expect(fs.readFile(outsidePath, "utf8")).resolves.toBe("outside");
    expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(true);
    expect((await fs.readdir(root)).filter((entry) => entry.startsWith(".fs-safe-replace")))
      .toEqual([]);
  });

  it("supports the synchronous replace variant", async () => {
    const root = await tempRoot("fs-safe-atomic-");
    const filePath = path.join(root, "sync", "state.txt");

    const result = replaceFileAtomicSync({
      filePath,
      content: "sync",
      syncTempFile: true,
      syncParentDir: true,
    });

    expect(result).toEqual({ method: "rename" });
    expect(fsSync.readFileSync(filePath, "utf8")).toBe("sync");
  });
});
