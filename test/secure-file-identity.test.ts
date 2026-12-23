import fsSync, { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realpathSync } from "../src/realpath.js";
import { readSecureFile } from "../src/secure-file.js";
import { itWin32, useTempDirs } from "./helpers/vitest.js";
import { onNextOpen } from "./helpers/secure-file.js";

const { tempRoot } = useTempDirs();
afterEach(() => vi.restoreAllMocks());

async function fixture(contents = "secret") {
  const root = await tempRoot("fs-safe-secure-identity-");
  const filePath = path.join(root, "secret");
  await fs.writeFile(filePath, contents, { mode: 0o600 });
  return { root, filePath };
}

function watchRejectedOpen(callback?: (handle: fs.FileHandle) => void | Promise<void>) {
  let opened: fs.FileHandle;
  let close: ReturnType<typeof vi.spyOn>;
  let read: ReturnType<typeof vi.spyOn>;
  let readFile: ReturnType<typeof vi.spyOn>;
  const open = onNextOpen((handle) => {
    opened = handle;
    close = vi.spyOn(handle, "close");
    read = vi.spyOn(handle, "read");
    readFile = vi.spyOn(handle, "readFile");
    return callback?.(handle);
  });
  return () => {
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(opened.fd).toBe(-1);
  };
}

describe("secure file exact identity", () => {
  it.each([
    { allowSymlink: false, platform: "linux" as const },
    { allowSymlink: false, platform: "win32" as const },
    { allowSymlink: true, platform: "linux" as const },
    { allowSymlink: true, platform: "win32" as const },
  ])("rejects replacement with insecure permissions allowed ($allowSymlink, $platform)", async ({ allowSymlink, platform }) => {
    const { root, filePath } = await fixture("original");
    const checkClosed = watchRejectedOpen(async () => {
      await fs.rename(filePath, path.join(root, "original"));
      await fs.writeFile(filePath, "replacement", { mode: 0o600 });
    });
    await expect(readSecureFile({
      filePath, trust: { allowSymlink }, inject: { platform }, permissions: { allowInsecure: true },
    })).rejects.toMatchObject({ code: "path-mismatch" });
    checkClosed();
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("replacement");
  });

  it("rejects a realpath replaced after pathname verification", async () => {
    const { root, filePath } = await fixture("original");
    const realpath = realpathSync.native;
    vi.spyOn(realpathSync, "native").mockImplementationOnce((...args) => {
      fsSync.renameSync(filePath, path.join(root, "original"));
      fsSync.writeFileSync(filePath, "replacement", { mode: 0o600 });
      return realpath(...args);
    });
    await expect(readSecureFile({ filePath, permissions: { allowInsecure: true } }))
      .rejects.toMatchObject({ code: "path-mismatch" });
  });

  itWin32("rejects a canonical stream alias before reading and closes the handle", async () => {
    const { filePath } = await fixture();
    const checkClosed = watchRejectedOpen();
    const realpath = realpathSync.native;
    const canonicalize = vi.spyOn(realpathSync, "native").mockImplementation(
      (candidate) => candidate === filePath
        ? `${filePath}:stream`
        : realpath(candidate),
    );

    await expect(readSecureFile({ filePath, permissions: { allowInsecure: true } }))
      .rejects.toMatchObject({
        code: "invalid-path",
        category: "policy",
        details: { reason: "windows-path-alias" },
      });
    expect(canonicalize).toHaveBeenCalledWith(filePath);
    checkClosed();
  });

  it("rejects an allowed symlink retargeted after open", async () => {
    const root = await tempRoot("fs-safe-secure-link-swap-");
    const original = path.join(root, "original");
    const replacement = path.join(root, "replacement");
    const filePath = path.join(root, "secret");
    await fs.writeFile(original, "original", { mode: 0o600 });
    await fs.writeFile(replacement, "replacement", { mode: 0o600 });
    await fs.symlink(original, filePath, "file");
    onNextOpen(async () => {
      await fs.unlink(filePath);
      await fs.symlink(replacement, filePath, "file");
    });
    await expect(readSecureFile({ filePath, trust: { allowSymlink: true }, permissions: { allowInsecure: true } }))
      .rejects.toMatchObject({ code: "path-mismatch" });
  });

  it("preserves numeric Node Stats as the public receipt", async () => {
    const { filePath } = await fixture();
    let exact: fsSync.BigIntStats;
    onNextOpen((handle) => {
      const stat = fsSync.fstatSync.bind(fsSync);
      vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
        const result = stat(fd, options);
        if (fd !== handle.fd) return result;
        if (options?.bigint) exact = result as fsSync.BigIntStats;
        return result;
      });
    });
    const result = await readSecureFile({ filePath, permissions: { allowInsecure: true } });
    expect(result.exactIdentity).toEqual({ dev: exact!.dev, ino: exact!.ino });
    expect(result.stat.ino).toBe(Number(exact!.ino));
    expect(result.stat).toBeInstanceOf(Stats);
    expect(result.stat.isFile()).toBe(true);
    for (const field of ["dev", "ino", "size", "mode", "uid"] as const) {
      expect(typeof result.stat[field]).toBe("number");
    }
    expect(result.buffer.toString()).toBe("secret");
  });

  it.each(["path", "realpath"] as const)("rejects a rounded numeric collision at the %s boundary", async (boundary) => {
    const { filePath } = await fixture();
    const ino = 9007199254740992n;
    onNextOpen((handle) => {
      const stat = fsSync.fstatSync.bind(fsSync);
      vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
        const result = stat(fd, options);
        if (fd !== handle.fd) return result;
        result.ino = options?.bigint ? ino : Number(ino);
        return result;
      });
    });
    const lstat = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const result = lstat(...args);
      const value = boundary === "path" ? ino + 1n : ino;
      result.ino = args[1]?.bigint ? value : Number(value);
      return result;
    });
    const stat = fsSync.statSync.bind(fsSync);
    vi.spyOn(fsSync, "statSync").mockImplementation((...args) => {
      const result = stat(...args);
      result.ino = args[1]?.bigint ? ino + 1n : Number(ino + 1n);
      return result;
    });
    await expect(readSecureFile({ filePath, permissions: { allowInsecure: true } }))
      .rejects.toMatchObject({ code: "path-mismatch" });
  });

  it.each(["descriptor", "path", "realpath"] as const)("bounds persistent unknown %s inspection and closes without reading", async (boundary) => {
    const { filePath } = await fixture();
    let inspections = 0;
    const checkClosed = watchRejectedOpen((handle) => {
      const stat = fsSync.fstatSync.bind(fsSync);
      vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
        const result = stat(fd, options);
        if (fd !== handle.fd) return result;
        if (boundary === "descriptor" && options?.bigint) {
          inspections++;
          result.ino = 0n;
        }
        return result;
      });
    });
    const lstat = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const result = lstat(...args);
      if (boundary === "path" && args[1]?.bigint) {
        inspections++;
        result.ino = 0n;
      }
      return result;
    });
    const stat = fsSync.statSync.bind(fsSync);
    vi.spyOn(fsSync, "statSync").mockImplementation((...args) => {
      const result = stat(...args);
      if (boundary === "realpath" && args[1]?.bigint) {
        inspections++;
        result.ino = 0n;
      }
      return result;
    });
    await expect(readSecureFile({
      filePath,
      inject: { platform: process.platform === "win32" ? "linux" : "win32" },
      permissions: { allowInsecure: true },
    })).rejects.toMatchObject({ code: "path-mismatch" });
    expect(inspections).toBe(process.platform === "win32" ? 2 : 1);
    checkClosed();
  });

  it("retries a transient path identity only on the actual Windows platform", async () => {
    const { filePath } = await fixture();
    const lstat = fsSync.lstatSync.bind(fsSync);
    let inspections = 0;
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const result = lstat(...args);
      if (args[1]?.bigint && ++inspections === 1) result.ino = 0n;
      return result;
    });
    const read = readSecureFile({
      filePath,
      inject: { platform: process.platform === "win32" ? "linux" : "win32" },
      permissions: { allowInsecure: true },
    });
    if (process.platform === "win32") {
      await expect(read).resolves.toMatchObject({ buffer: Buffer.from("secret") });
      expect(inspections).toBe(2);
    } else {
      await expect(read).rejects.toMatchObject({ code: "path-mismatch" });
      expect(inspections).toBe(1);
    }
  });
});

describe("secure file hardlink rejection", () => {
  it("rejects an outside inode hardlinked into a trusted directory before reading", async () => {
    const base = await tempRoot("fs-safe-secure-hardlink-");
    const trustedDir = path.join(base, "trusted");
    const outsidePath = path.join(base, "outside-secret");
    const aliasPath = path.join(trustedDir, "credential");
    await fs.mkdir(trustedDir);
    await fs.writeFile(outsidePath, "outside bytes", { mode: 0o600 });
    await fs.link(outsidePath, aliasPath);
    let read: ReturnType<typeof vi.spyOn>;
    onNextOpen((handle) => {
      read = vi.spyOn(handle, "read");
    });

    await expect(readSecureFile({
      filePath: aliasPath,
      trust: { trustedDirs: [trustedDir] },
      permissions: { allowInsecure: true },
    })).rejects.toMatchObject({ code: "hardlink" });
    expect(read!).not.toHaveBeenCalled();
  });

  it("rejects a hardlink introduced after reading but before bytes are returned", async () => {
    const base = await tempRoot("fs-safe-secure-late-hardlink-");
    const trustedDir = path.join(base, "trusted");
    const filePath = path.join(trustedDir, "credential");
    const outsideAlias = path.join(base, "late-alias");
    await fs.mkdir(trustedDir);
    await fs.writeFile(filePath, "secret bytes", { mode: 0o600 });
    let close: ReturnType<typeof vi.spyOn>;
    let read: ReturnType<typeof vi.spyOn>;
    onNextOpen((handle) => {
      close = vi.spyOn(handle, "close");
      const readChunk = handle.read.bind(handle);
      read = vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
        const result = await readChunk(...args);
        await fs.link(filePath, outsideAlias);
        return result;
      });
    });

    await expect(readSecureFile({
      filePath,
      trust: { trustedDirs: [trustedDir] },
      permissions: { allowInsecure: true },
    })).rejects.toMatchObject({ code: "hardlink" });
    expect(read!).toHaveBeenCalledTimes(1);
    expect(close!).toHaveBeenCalledTimes(1);
    await expect(fs.readFile(outsideAlias, "utf8")).resolves.toBe("secret bytes");
  });
});
