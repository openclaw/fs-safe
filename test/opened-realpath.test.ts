import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveOpenedFileRealPathForHandle } from "../src/opened-realpath.js";
import { realpathSync } from "../src/realpath.js";
import { itPosix, useTempDirs } from "./helpers/vitest.js";

describe("opened file realpath resolution", () => {
  const { tempRoot } = useTempDirs();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function withOpenedFile(
    prefix: string,
    name: string,
    run: (fixture: {
      directory: string;
      filePath: string;
      handle: Awaited<ReturnType<typeof fs.open>>;
    }) => Promise<void>,
  ): Promise<void> {
    const directory = await tempRoot(prefix);
    const filePath = path.join(directory, name);
    await fs.writeFile(filePath, name, "utf8");
    const handle = await fs.open(filePath, "r");
    try {
      await run({ directory, filePath, handle });
    } finally {
      await handle.close();
    }
  }

  function blockDescriptorPathLookups(
    fd: number,
    pathError?: { path: string; code: string },
  ): void {
    const realpath = realpathSync.native;
    const descriptorPaths = new Set([`/proc/self/fd/${fd}`, `/dev/fd/${fd}`]);

    vi.spyOn(fsSync, "readlinkSync").mockImplementation(() => {
      throw Object.assign(new Error("descriptor path unavailable"), { code: "ENOENT" });
    });

    vi.spyOn(realpathSync, "native").mockImplementation((target) => {
      if (descriptorPaths.has(String(target))) {
        throw Object.assign(new Error("descriptor path unavailable"), { code: "ENOENT" });
      }
      if (String(target) === pathError?.path) {
        throw Object.assign(new Error("path lookup failed"), { code: pathError.code });
      }
      return realpath(target);
    });
  }

  it("falls back to the supplied path when descriptor paths are unavailable", async () => {
    await withOpenedFile("fs-safe-opened-realpath-", "current.txt", async ({ filePath, handle }) => {
      blockDescriptorPathLookups(handle.fd);
      await expect(resolveOpenedFileRealPathForHandle(handle, filePath)).resolves.toBe(
        await fs.realpath(filePath),
      );
    });
  });

  it("preserves non-not-found errors from the supplied path", async () => {
    await withOpenedFile("fs-safe-opened-realpath-error-", "denied.txt", async ({ filePath, handle }) => {
      blockDescriptorPathLookups(handle.fd, { path: filePath, code: "EACCES" });
      await expect(resolveOpenedFileRealPathForHandle(handle, filePath)).rejects.toMatchObject({
        code: "EACCES",
      });
    });
  });

  itPosix("finds a renamed open file by identity in its original parent", async () => {
    await withOpenedFile("fs-safe-opened-realpath-renamed-", "before.txt", async ({
      directory,
      filePath,
      handle,
    }) => {
      const renamedPath = path.join(directory, "after.txt");
      await fs.rename(filePath, renamedPath);
      blockDescriptorPathLookups(handle.fd);
      await expect(resolveOpenedFileRealPathForHandle(handle, filePath)).resolves.toBe(
        await fs.realpath(renamedPath),
      );
    });
  });

  itPosix("rejects an unlinked open file when no path with its identity remains", async () => {
    await withOpenedFile("fs-safe-opened-realpath-unlinked-", "unlinked.txt", async ({ filePath, handle }) => {
      await fs.unlink(filePath);
      blockDescriptorPathLookups(handle.fd);
      await expect(resolveOpenedFileRealPathForHandle(handle, filePath)).rejects.toMatchObject({
        code: "path-mismatch",
      });
    });
  });

  itPosix("chooses the same renamed alias regardless of directory enumeration order", async () => {
    await withOpenedFile("fs-safe-opened-aliases-", "original", async ({ directory, filePath, handle }) => {
      const first = path.join(directory, "alpha");
      await fs.rename(filePath, path.join(directory, "beta"));
      await fs.link(path.join(directory, "beta"), first);
      blockDescriptorPathLookups(handle.fd);
      const expected = await fs.realpath(first);
      const readdir = fs.readdir;
      const entries = vi.spyOn(fs, "readdir");
      entries.mockImplementationOnce(async (...args) => (await readdir(...args)).sort().reverse());
      await expect(resolveOpenedFileRealPathForHandle(handle, filePath)).resolves.toBe(expected);
      entries.mockImplementationOnce(async (...args) => (await readdir(...args)).sort());
      await expect(resolveOpenedFileRealPathForHandle(handle, filePath)).resolves.toBe(expected);
      expect(entries).toHaveBeenCalledTimes(2);
    });
  });

  itPosix("rejects cleanly when an opened file and its parent are both removed", async () => {
    await withOpenedFile("fs-safe-opened-realpath-removed-parent-", "removed.txt", async ({
      directory,
      filePath,
      handle,
    }) => {
      await fs.unlink(filePath);
      await fs.rmdir(directory);
      blockDescriptorPathLookups(handle.fd);
      await expect(resolveOpenedFileRealPathForHandle(handle, filePath)).rejects.toMatchObject({
        code: "path-mismatch",
      });
    });
  });
});
