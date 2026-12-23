import { spawn } from "node:child_process";
import fsSync, { type PathLike } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectFsSafeError } from "./helpers/security.js";
import { itPosix, useRealTempDirs } from "./helpers/vitest.js";
import {
  ensureDurableDirectory,
  pinDirectory,
  syncDirectory,
  syncDirectoryBestEffort,
  syncDirectoryBestEffortSync,
  syncDirectorySync,
} from "../src/directory-durability.js";
import { FsSafeError } from "../src/errors.js";

const { tempDirs, tempRoot } = useRealTempDirs();

function isDirectoryOpen(flags: string | number | undefined): boolean {
  return (
    flags === "r" ||
    (typeof flags === "number" && (flags & fsSync.constants.O_DIRECTORY) !== 0)
  );
}

function spyOnDirectoryOpen(
  inspect: (opened: {
    filePath: PathLike;
    flags: string | number;
    handle: FileHandle;
  }) => Promise<void> | void,
): void {
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
    const handle = await open(filePath, flags, mode);
    await inspect({ filePath, flags, handle });
    return handle;
  });
}

async function createFifo(filePath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("mkfifo", [filePath]);
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`mkfifo exited ${code}`));
      }
    });
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
});

describe("directory durability", () => {
  it("pins, syncs, and revalidates a directory identity", async () => {
    const directory = await tempRoot("fs-safe-directory-pin-");
    const pinned = await pinDirectory(directory, { label: "test directory" });

    expect(pinned.receipt).toMatchObject({ path: directory, realPath: directory });
    await expect(pinned.assertCurrent()).resolves.toBeUndefined();
    if (process.platform === "win32") {
      await expect(pinned.sync()).resolves.toMatchObject({
        status: expect.stringMatching(/^(?:synced|unsupported)$/u),
      });
    } else {
      await expect(pinned.sync()).resolves.toEqual({ status: "synced" });
    }
    await pinned.close();
    await expect(pinned.close()).resolves.toBeUndefined();
    await expect(pinned.assertCurrent()).rejects.toMatchObject({ code: "helper-failed" });
  });

  it("rejects non-directory and symlink inputs", async () => {
    const root = await tempRoot("fs-safe-directory-kind-");
    const filePath = path.join(root, "file");
    await fs.writeFile(filePath, "file");
    const invalidFile = pinDirectory(filePath);
    await expect(invalidFile).rejects.toMatchObject({ code: "not-file" });
    await expect(invalidFile).rejects.toBeInstanceOf(FsSafeError);

    if (process.platform !== "win32") {
      const linkPath = path.join(root, "link");
      await fs.symlink(root, linkPath);
      await expect(pinDirectory(linkPath)).rejects.toMatchObject({ code: "not-file" });
    }
  });

  itPosix("syncs every newly created parent edge through the nearest existing ancestor", async () => {
    const root = await tempRoot("fs-safe-durable-parent-");
    const directoryPath = path.join(root, "one", "two", "three");
    const syncedPaths: string[] = [];
    spyOnDirectoryOpen(async ({ filePath, flags, handle }) => {
      if (isDirectoryOpen(flags)) {
        const resolvedPath = path.resolve(String(filePath));
        const originalSync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          syncedPaths.push(resolvedPath);
          await originalSync();
        });
      }
    });

    const receipt = await ensureDurableDirectory({ directoryPath, mode: 0o700 });

    expect(receipt).toMatchObject({
      path: directoryPath,
      parentSync: { status: "synced" },
    });
    expect(syncedPaths).toEqual([
      path.join(root, "one", "two"),
      path.join(root, "one"),
      root,
    ]);
    expect((await fs.stat(directoryPath)).mode & 0o777).toBe(0o700);
  });

  itPosix.each(["sync", "async", "create"] as const)("keeps the %s operation failure when closing also fails", async kind => {
    const directory = await tempRoot("fs-safe-directory-double-failure-");
    const primary = Object.assign(new Error("operation failed"), { code: "EIO" });
    const closeError = new Error("close failed");
    const close = fsSync.closeSync;
    let closes = 0;
    if (kind === "sync") {
      vi.spyOn(fsSync, "fsyncSync").mockImplementationOnce(() => { throw primary; });
      vi.spyOn(fsSync, "closeSync").mockImplementationOnce(fd => {
        closes++;
        close(fd);
        throw closeError;
      });
    } else {
      spyOnDirectoryOpen(({ handle }) => {
        const release = handle.close.bind(handle);
        vi.spyOn(handle, "sync").mockRejectedValue(primary);
        vi.spyOn(handle, "close").mockImplementation(async () => {
          closes++;
          await release();
          throw closeError;
        });
      });
    }
    const operation = async () => {
      if (kind === "sync") return syncDirectorySync(directory);
      if (kind === "async") return syncDirectory(directory);
      return ensureDurableDirectory({
        directoryPath: path.join(directory, "child"),
        create: async () => { throw primary; },
      });
    };
    await expect(operation()).rejects.toBe(primary);
    expect(closes).toBe(1);
  });

  itPosix("waits for every directory pin to close and preserves the first close failure", async () => {
    const root = await tempRoot("fs-safe-durable-close-");
    const directoryPath = path.join(root, "child");
    const firstClose = Promise.withResolvers<void>();
    const releaseChild = Promise.withResolvers<void>();
    let childClose: Promise<void> | undefined;
    const parentError = new Error("parent close");
    spyOnDirectoryOpen(({ filePath, flags, handle }) => {
      if (!isDirectoryOpen(flags)) return;
      const close = handle.close.bind(handle);
      if (filePath === directoryPath) {
        vi.spyOn(handle, "close").mockImplementation(async () => {
          childClose = releaseChild.promise.then(close);
          await childClose;
          throw new Error("child close");
        });
      } else if (filePath === root) {
        vi.spyOn(handle, "close").mockImplementation(async () => {
          await close();
          firstClose.resolve();
          throw parentError;
        });
      }
    });
    let settled = false;
    const outcome = ensureDurableDirectory({ directoryPath })
      .catch((error: unknown) => error)
      .finally(() => { settled = true; });
    try {
      await Promise.race([firstClose.promise, outcome]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      releaseChild.resolve();
      await outcome;
      await childClose;
    }
    expect(await outcome).toBe(parentError);
    expect(childClose).toBeDefined();
  });

  it("returns not-needed for an existing directory", async () => {
    const directoryPath = await tempRoot("fs-safe-durable-existing-");
    const identity = await fs.lstat(directoryPath, { bigint: true });

    await expect(
      ensureDurableDirectory({ directoryPath, expectedExistingIdentity: identity }),
    ).resolves.toMatchObject({
      path: directoryPath,
      parentSync: { status: "not-needed" },
    });
  });

  it("uses a caller-provided creator", async () => {
    const root = await tempRoot("fs-safe-durable-creator-");
    const directoryPath = path.join(root, "one", "two");
    const create = vi.fn(async (targetPath: string) => {
      await fs.mkdir(targetPath, { recursive: true });
    });

    await expect(ensureDurableDirectory({ directoryPath, create })).resolves.toMatchObject({
      path: directoryPath,
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(directoryPath);
  });

  itPosix("does not follow a symlink planted in a missing directory chain", async () => {
    const root = await tempRoot("fs-safe-durable-symlink-chain-");
    const outside = await tempRoot("fs-safe-durable-symlink-outside-");
    const firstSegment = path.join(root, "one");
    const displacedSegment = path.join(root, "displaced-one");
    const directoryPath = path.join(firstSegment, "two");
    const originalMkdir = fs.mkdir.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "mkdir").mockImplementation(async (targetPath, options) => {
      const result = await originalMkdir(targetPath, options);
      if (!swapped && path.resolve(String(targetPath)) === firstSegment) {
        swapped = true;
        await fs.rename(firstSegment, displacedSegment);
        await fs.symlink(outside, firstSegment);
      }
      return result;
    });

    await expectFsSafeError(ensureDurableDirectory({ directoryPath }), "symlink");
    expect(swapped).toBe(true);
    await expect(fs.readdir(outside)).resolves.toEqual([]);
  });

  it("rejects a creator that does not produce the requested path", async () => {
    const root = await tempRoot("fs-safe-durable-missing-create-");
    const directoryPath = path.join(root, "missing");

    await expect(
      ensureDurableDirectory({ directoryPath, create: async () => undefined }),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an expected identity when the requested directory is missing", async () => {
    const root = await tempRoot("fs-safe-durable-missing-expected-");
    const directoryPath = path.join(root, "missing");
    const identity = await fs.lstat(root);

    await expectFsSafeError(ensureDurableDirectory({ directoryPath, expectedExistingIdentity: identity }), "path-mismatch");
  });

  it("fails when a newly created parent edge cannot be synced", async () => {
    const root = await tempRoot("fs-safe-durable-failure-");
    const directoryPath = path.join(root, "one", "two");
    spyOnDirectoryOpen(async ({ filePath, flags, handle }) => {
      if (isDirectoryOpen(flags) && path.resolve(String(filePath)) === root) {
        vi.spyOn(handle, "sync").mockRejectedValue(
          Object.assign(new Error("parent sync failed"), { code: "EIO" }),
        );
      }
    });

    await expect(ensureDurableDirectory({ directoryPath })).rejects.toMatchObject({
      code: "helper-failed",
      cause: { code: "EIO" },
    });
    expect((await fs.stat(directoryPath)).isDirectory()).toBe(true);
  });

  itPosix("detects a created directory replaced while its parent edge is synced", async () => {
    const root = await tempRoot("fs-safe-durable-race-");
    const directoryPath = path.join(root, "one", "two");
    const displacedPath = path.join(root, "displaced-two");
    const originalOpen = fs.open.bind(fs);
    let replaced = false;
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await originalOpen(filePath, flags, mode);
      if (
        isDirectoryOpen(flags) &&
        path.resolve(String(filePath)) === path.join(root, "one")
      ) {
        const originalSync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          replaced = true;
          await fs.rename(directoryPath, displacedPath);
          await fs.mkdir(directoryPath);
          await originalSync();
        });
      }
      return handle;
    });

    await expectFsSafeError(ensureDurableDirectory({ directoryPath }), "path-mismatch");
    expect(replaced).toBe(true);
  });

  itPosix("rejects an expected existing target replaced before it can be pinned", async () => {
    const directoryPath = await tempRoot("fs-safe-durable-existing-race-");
    const displacedPath = `${directoryPath}.displaced`;
    tempDirs.push(displacedPath);
    const expectedIdentity = await fs.lstat(directoryPath, { bigint: true });
    const originalOpen = fs.open.bind(fs);
    let replaced = false;
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      if (
        !replaced &&
        isDirectoryOpen(flags) &&
        path.resolve(String(filePath)) === directoryPath
      ) {
        replaced = true;
        await fs.rename(directoryPath, displacedPath);
        await fs.mkdir(directoryPath);
      }
      return await originalOpen(filePath, flags, mode);
    });

    await expectFsSafeError(ensureDurableDirectory({ directoryPath, expectedExistingIdentity: expectedIdentity }), "path-mismatch");
    expect(replaced).toBe(true);
  });

  itPosix("rejects a FIFO swapped into a directory path without blocking", async () => {
    const directoryPath = await tempRoot("fs-safe-durable-fifo-");
    const displacedPath = `${directoryPath}.displaced`;
    tempDirs.push(displacedPath);
    const originalOpen = fs.open.bind(fs);
    let replaced = false;
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      if (
        !replaced &&
        isDirectoryOpen(flags) &&
        path.resolve(String(filePath)) === directoryPath
      ) {
        expect(typeof flags).toBe("number");
        const numericFlags = flags as number;
        expect(numericFlags & fsSync.constants.O_DIRECTORY).toBe(fsSync.constants.O_DIRECTORY);
        expect(numericFlags & fsSync.constants.O_NOFOLLOW).toBe(fsSync.constants.O_NOFOLLOW);
        expect(numericFlags & fsSync.constants.O_NONBLOCK).toBe(fsSync.constants.O_NONBLOCK);
        replaced = true;
        await fs.rename(directoryPath, displacedPath);
        await createFifo(directoryPath);
      }
      return await originalOpen(filePath, flags, mode);
    });

    await expect(pinDirectory(directoryPath)).rejects.toBeDefined();
    expect(replaced).toBe(true);
    await fs.unlink(directoryPath).catch(() => undefined);
  });

  itPosix("syncs the pinned parent when its path is transiently replaced", async () => {
    const root = await tempRoot("fs-safe-durable-parent-race-");
    const directoryPath = path.join(root, "one", "two");
    const parentPath = path.dirname(directoryPath);
    const displacedParentPath = path.join(root, "owned-parent");
    const replacementParentPath = path.join(root, "replacement-parent");
    const originalOpen = fs.open.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await originalOpen(filePath, flags, mode);
      if (isDirectoryOpen(flags) && path.resolve(String(filePath)) === parentPath) {
        const originalSync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          swapped = true;
          await fs.rename(parentPath, displacedParentPath);
          await fs.mkdir(parentPath);
          await originalSync();
          await fs.rename(parentPath, replacementParentPath);
          await fs.rename(displacedParentPath, parentPath);
        });
      }
      return handle;
    });

    await expect(ensureDurableDirectory({ directoryPath })).resolves.toMatchObject({
      parentSync: { status: "synced" },
    });
    expect(swapped).toBe(true);
  });

  type FailureRoute = {
    platform: "linux" | "win32";
    variant: "async" | "sync";
    site: "open" | "sync";
    code: string;
  };

  function injectFailure({ variant, site, code }: FailureRoute) {
    const failure = Object.assign(new Error(code), { code });
    if (site === "sync") {
      spyOnDirectoryOpen(({ handle }) => { vi.spyOn(handle, "sync").mockRejectedValue(failure); });
    } else if (variant === "async") {
      vi.spyOn(fs, "open").mockRejectedValue(failure);
    } else {
      vi.spyOn(fsSync, "openSync").mockImplementation(() => { throw failure; });
    }
  }

  it.each<FailureRoute>([
    ...["EINVAL", "ENOSYS", "ENOTSUP"].map(code => ({ platform: "linux", variant: "async", site: "sync", code } as const)),
    ...["EACCES", "EPERM", "EIO"].map(code => ({ platform: "win32", variant: "async", site: "open", code } as const)),
    { platform: "win32", variant: "sync", site: "open", code: "EACCES" },
  ])("propagates $platform $variant directory $site failure $code", async row => {
    vi.spyOn(process, "platform", "get").mockReturnValue(row.platform);
    const directoryPath = await tempRoot("fs-safe-directory-strict-failure-");
    injectFailure(row);
    if (row.variant === "async") {
      await expect(syncDirectory(directoryPath)).rejects.toMatchObject({ code: row.code });
    } else {
      expect(() => syncDirectorySync(directoryPath)).toThrow(expect.objectContaining({ code: row.code }));
    }
  });

  it.each<FailureRoute>([
    ...["EACCES", "EINVAL", "EISDIR", "ENOSYS", "ENOTSUP", "EPERM"].map(code => ({ platform: "win32", variant: "async", site: "sync", code } as const)),
    ...(["async", "sync"] as const).map(variant => ({ platform: "win32", variant, site: "open", code: "EISDIR" } as const)),
  ])("reports $variant Windows directory $site failure $code as unsupported", async row => {
    vi.spyOn(process, "platform", "get").mockReturnValue(row.platform);
    const directoryPath = await tempRoot("fs-safe-directory-unsupported-failure-");
    injectFailure(row);
    const result = row.variant === "async" ? await syncDirectory(directoryPath) : syncDirectorySync(directoryPath);
    expect(result).toEqual({ status: "unsupported", code: row.code });
  });

  itPosix("detects a directory replaced during one-shot synchronization", async () => {
    const directoryPath = await tempRoot("fs-safe-one-shot-race-");
    const displacedPath = `${directoryPath}.displaced`;
    tempDirs.push(displacedPath);
    spyOnDirectoryOpen(async ({ filePath, flags, handle }) => {
      const originalSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        await fs.rename(directoryPath, displacedPath);
        await fs.mkdir(directoryPath);
        await originalSync();
      });
    });

    await expect(syncDirectory(directoryPath)).rejects.toMatchObject({ code: "path-mismatch" });
  });

  it("supports synchronous directory sync and best-effort variants", async () => {
    const directoryPath = await tempRoot("fs-safe-sync-variants-");
    if (process.platform === "win32") {
      expect(syncDirectorySync(directoryPath).status).toMatch(/^(?:synced|unsupported)$/u);
    } else {
      expect(syncDirectorySync(directoryPath)).toEqual({ status: "synced" });
    }
    await expect(syncDirectoryBestEffort(directoryPath)).resolves.toBeUndefined();
    expect(() => syncDirectoryBestEffortSync(directoryPath)).not.toThrow();
  });

  it("keeps best-effort sync non-throwing for real I/O failures", async () => {
    const directoryPath = await tempRoot("fs-safe-sync-best-effort-");
    spyOnDirectoryOpen(async ({ filePath, flags, handle }) => {
      vi.spyOn(handle, "sync").mockRejectedValue(Object.assign(new Error("I/O"), { code: "EIO" }));
    });

    await expect(syncDirectoryBestEffort(directoryPath)).resolves.toBeUndefined();
    await expect(syncDirectoryBestEffort(path.join(directoryPath, "missing"))).resolves.toBeUndefined();
    expect(() => syncDirectoryBestEffortSync(path.join(directoryPath, "missing"))).not.toThrow();
  });
});
