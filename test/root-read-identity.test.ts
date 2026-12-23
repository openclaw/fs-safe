import fsSync, { Stats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { root } from "../src/root.js";
import { realpathSync } from "../src/realpath.js";
import * as realpathOwner from "../src/realpath.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { observeOpenedHandle } from "./helpers/root-read-observer.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();
const originalIno = 9007199254740992n;
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
  __setFsSafeTestHooksForTest(undefined);
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", originalPlatform);
});

function mockDescriptorInode(handle: FileHandle, ino: bigint | undefined) {
  function project(stat: fsSync.Stats | fsSync.BigIntStats) {
    if (ino === undefined) return stat;
    if (typeof stat.ino === "bigint") stat.ino = ino;
    else if (ino !== 0n) stat.ino = Number(ino);
    return stat;
  }
  const stat = handle.stat.bind(handle);
  vi.spyOn(handle, "stat").mockImplementation(async options => project(await stat(options)));
  const fstat = fsSync.fstatSync.bind(fsSync);
  vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
    const result = fstat(fd, options);
    return fd === handle.fd ? project(result) : result;
  });
}

describe("root read exact identity", () => {
  it.each(["reject", "follow-within-root"] as const)(
    "rejects a parent swap whose inode numbers round equally (%s)",
    async (symlinks) => {
      const directory = await tempRoot("fs-safe-root-read-exact-");
      const scoped = await root(directory);
      const parent = path.join(scoped.rootReal, "parent");
      const displaced = path.join(scoped.rootReal, "displaced");
      const replacement = path.join(scoped.rootReal, "replacement");
      const filePath = path.join(parent, "value");
      await fs.mkdir(parent);
      await fs.mkdir(replacement);
      await fs.writeFile(filePath, "original");
      await fs.writeFile(path.join(replacement, "value"), "replacement");
      let swapped = false;
      const observed = observeOpenedHandle(filePath);
      function pathIdentity(candidate: fsSync.PathLike, stat: fsSync.Stats | fsSync.BigIntStats) {
        if (String(candidate) === filePath) {
          const ino = swapped ? originalIno + 1n : originalIno;
          stat.ino = typeof stat.ino === "bigint" ? ino : Number(ino);
        }
        return stat;
      }
      for (const operation of ["lstatSync", "statSync"] as const) {
        const actual = fsSync[operation].bind(fsSync);
        vi.spyOn(fsSync, operation).mockImplementation((...args) => pathIdentity(args[0], actual(...args)));
      }
      for (const operation of ["lstat", "stat"] as const) {
        const actual = fs[operation].bind(fs);
        vi.spyOn(fs, operation).mockImplementation(async (...args) => pathIdentity(args[0], await actual(...args)));
      }
      __setFsSafeTestHooksForTest({
        async afterPreOpenLstat(candidate) {
          if (candidate !== filePath || swapped) return;
          await fs.rename(parent, displaced);
          await fs.rename(replacement, parent);
          swapped = true;
        },
        afterOpen(candidate, handle) {
          if (candidate !== filePath) return;
          observed.hook(candidate, handle);
          mockDescriptorInode(handle, originalIno + 1n);
        },
      });

      expect(Number(originalIno)).toBe(Number(originalIno + 1n));
      await expect(scoped.readText("parent/value", { symlinks })).rejects.toMatchObject({ code: "path-mismatch" });
      expect(swapped).toBe(true);
      expect(observed.close).toHaveBeenCalledTimes(1);
      expect(observed.read).not.toHaveBeenCalled();
      await expect(fs.readFile(path.join(displaced, "value"), "utf8")).resolves.toBe("original");
      await expect(fs.readFile(filePath, "utf8")).resolves.toBe("replacement");
    },
  );

  it.each(["preview", "descriptor", "pathname", "realpath"] as const)(
    "rejects persistent unknown %s identity without reading",
    async (boundary) => {
      const directory = await tempRoot("fs-safe-root-read-unknown-");
      const scoped = await root(directory);
      const filePath = path.join(scoped.rootReal, "value");
      await fs.writeFile(filePath, "original");
      let opened = false;
      let canonical = false;
      const observed = observeOpenedHandle(filePath);
      function unknownPath(candidate: fsSync.PathLike, stat: fsSync.Stats | fsSync.BigIntStats) {
        const atBoundary = (boundary === "preview" && !opened) || (boundary === "pathname" && opened) ||
          (boundary === "realpath" && canonical);
        if (String(candidate) === filePath && typeof stat.ino === "bigint" && atBoundary) stat.ino = 0n;
        return stat;
      }
      const lstat = fsSync.lstatSync.bind(fsSync);
      vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => unknownPath(args[0], lstat(...args)));
      const lstatAsync = fs.lstat.bind(fs);
      vi.spyOn(fs, "lstat").mockImplementation(async (...args) => unknownPath(args[0], await lstatAsync(...args)));
      const resolveAsync = realpathOwner.realpathNative;
      vi.spyOn(realpathOwner, "realpathNative").mockImplementation(async candidate => {
        const result = await resolveAsync(candidate);
        if (opened && candidate === filePath) canonical = true;
        return result;
      });
      const realpath = realpathSync.native;
      vi.spyOn(realpathSync, "native").mockImplementation((...args) => {
        const result = realpath(...args);
        if (opened && String(args[0]) === filePath) canonical = true;
        return result;
      });
      __setFsSafeTestHooksForTest({
        afterOpen(candidate, handle) {
          if (candidate !== filePath) return;
          opened = true;
          observed.hook(candidate, handle);
          mockDescriptorInode(handle, boundary === "descriptor" ? 0n : undefined);
        },
      });

      await expect(scoped.readText("value")).rejects.toMatchObject({ code: "path-mismatch" });
      if (boundary === "preview" && process.platform === "win32") {
        expect(opened).toBe(false);
      } else {
        expect(observed.close).toHaveBeenCalledTimes(1);
        expect(observed.read).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps the public receipt numeric", async () => {
    const directory = await tempRoot("fs-safe-root-read-receipt-");
    await fs.writeFile(path.join(directory, "value"), "original");
    const scoped = await root(directory);
    const result = await scoped.read("value");
    expect(result.stat).toBeInstanceOf(Stats);
    expect(typeof result.stat.ino).toBe("number");
    expect(result.buffer.toString()).toBe("original");
  });

  it.each([false, true])("handles a Windows preview retry (lookup fails: %s)", async (fails) => {
    const directory = await tempRoot("fs-safe-root-preview-retry-");
    const scoped = await root(directory);
    const filePath = path.join(scoped.rootReal, "value");
    await fs.writeFile(filePath, "original");
    Object.defineProperty(process, "platform", { value: "win32" });
    let inspections = 0;
    const beforeOpen = vi.fn();
    __setFsSafeTestHooksForTest({ beforeOpen });
    const failure = Object.assign(new Error("re-inspection denied"), { code: "EACCES" });
    const lstat = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stat = lstat(...args);
      if (String(args[0]) === filePath && args[1]?.bigint && beforeOpen.mock.calls.length === 0) {
        inspections++;
        if (inspections === 1) stat.ino = 0n;
        else if (fails) throw failure;
      }
      return stat;
    });
    const pending = scoped.readText("value");
    if (fails) {
      await expect(pending).rejects.toBe(failure);
      expect(beforeOpen).not.toHaveBeenCalled();
    } else {
      await expect(pending).resolves.toBe("original");
      expect(beforeOpen).toHaveBeenCalledTimes(1);
    }
    expect(inspections).toBe(2);
  });
});
