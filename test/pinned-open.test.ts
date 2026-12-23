import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openPinnedFileSync, type PinnedOpenSyncFs } from "../src/pinned-open.js";
import { itPosix, useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();

async function directory() {
  const nested = path.join(await tempRoot("fs-safe-open-"), "nested");
  await fsp.mkdir(nested);
  return nested;
}

describe("openPinnedFileSync", () => {
  it.each([
    { name: "missing files", reason: "path", setup: async () => ({
      filePath: path.join(await tempRoot("fs-safe-open-"), "missing.txt"),
    }) },
    { name: "directories by default", reason: "validation", setup: async () => ({
      filePath: await directory(),
    }) },
    {
      name: "symlink paths when rejectPathSymlink is enabled",
      reason: "validation",
      setup: async () => {
        const root = await tempRoot("fs-safe-open-");
        const target = path.join(root, "target.txt");
        const filePath = path.join(root, "link.txt");
        await fsp.writeFile(target, "hello");
        await fsp.symlink(target, filePath);
        return { filePath, rejectPathSymlink: true };
      },
    },
    {
      name: "files larger than maxBytes",
      reason: "validation",
      setup: async () => {
        const filePath = path.join(await tempRoot("fs-safe-open-"), "payload.txt");
        await fsp.writeFile(filePath, "hello");
        return { filePath, maxBytes: 4 };
      },
    },
  ])("fails for $name", async ({ setup, reason }) => {
    expect(openPinnedFileSync(await setup())).toMatchObject({ ok: false, reason });
  });

  it("accepts directories when allowedType is directory", async () => {
    const opened = openPinnedFileSync({
      filePath: await directory(), allowedType: "directory", rejectHardlinks: true,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      expect(opened.stat.isDirectory()).toBe(true);
    } finally {
      fs.closeSync(opened.fd);
    }
  });

  it("rejects post-open validation mismatches and closes the fd", () => {
    const realPath = "/real/file.txt";
    const realpathSync = () => realPath;
    const closeSync = vi.fn();
    const ioFs: PinnedOpenSyncFs = {
      constants: fs.constants,
      realpathSync: Object.assign(realpathSync, { native: realpathSync }) as typeof fs.realpathSync,
      lstatSync: ((candidate: fs.PathLike, options?: { bigint?: boolean }) => {
        expect(candidate).toBe(realPath);
        return fileStat(1, options?.bigint);
      }) as typeof fs.lstatSync,
      openSync: () => 42,
      fstatSync: ((_: number, options?: { bigint?: boolean }) => fileStat(2, options?.bigint)) as typeof fs.fstatSync,
      closeSync,
    };
    expect(openPinnedFileSync({ filePath: "/input/file.txt", ioFs }))
      .toMatchObject({ ok: false, reason: "validation" });
    expect(closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  it("reports non-path filesystem failures as io errors", () => {
    const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const opened = openPinnedFileSync({
      filePath: "/input/file.txt",
      rejectPathSymlink: true,
      ioFs: { ...fs, lstatSync: () => { throw error; } },
    });
    expect(opened).toMatchObject({ ok: false, reason: "io", error });
  });

  itPosix("rejects a raced FIFO without blocking the descriptor open", async () => {
    const root = await tempRoot("fs-safe-open-fifo-");
    const filePath = path.join(root, "value");
    const displacedPath = path.join(root, "value.displaced");
    await fsp.writeFile(filePath, "regular");
    let swapped = false;
    const ioFs: PinnedOpenSyncFs = {
      ...fs,
      openSync: (candidate, flags, mode) => {
        expect(typeof flags).toBe("number");
        expect((flags as number) & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
        fs.renameSync(filePath, displacedPath);
        expect(spawnSync("mkfifo", [filePath]).status).toBe(0);
        swapped = true;
        return fs.openSync(candidate, flags, mode);
      },
    };

    const opened = openPinnedFileSync({ filePath, ioFs });

    expect(opened).toMatchObject({ ok: false, reason: "validation" });
    expect(swapped).toBe(true);
  });
});

function fileStat(dev: number, bigint = false) {
  const one = bigint ? 1n : 1;
  return {
    isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false,
    dev: bigint ? BigInt(dev) : dev, ino: one, nlink: one, size: one,
  } as fs.Stats | fs.BigIntStats;
}
