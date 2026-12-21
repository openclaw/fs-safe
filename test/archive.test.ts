import fsSync, { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import {
  ARCHIVE_LIMIT_ERROR_CODE,
  type ArchiveSecurityError,
  extractArchive,
  resolvePackedRootDir,
} from "../src/archive.js";
import { __resetFsSafeNativeConfigForTest, configureFsSafeNative } from "../src/native-config.js";
import { realpathSync } from "../src/realpath.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import {
  buildRandomTempFilePath,
  sanitizeTempFileName,
  tempFile,
  withTempFile,
} from "../src/temp-target.js";

const { tempRoot } = useTempDirs();

beforeEach(() => {
  configureFsSafeNative({ mode: "off" });
});

async function zipFixture(prefix: string) {
  const root = await tempRoot(prefix);
  const archivePath = path.join(root, "pkg.zip");
  const destDir = path.join(root, "dest");
  await fs.mkdir(destDir);
  return { root, archivePath, destDir };
}

async function writeZip(archivePath: string, zip: JSZip, platform: "UNIX" | "DOS" = "DOS") {
  const bytes = await zip.generateAsync({ type: "nodebuffer", platform });
  await fs.writeFile(archivePath, bytes);
  return bytes;
}

afterEach(() => {
  vi.restoreAllMocks();
  __resetFsSafeNativeConfigForTest();
  __setFsSafeTestHooksForTest(undefined);
});

describe("archive extraction", () => {
  it("extracts zip archives through safe destination checks", async () => {
    const { archivePath, destDir } = await zipFixture("fs-safe-archive-");
    const zip = new JSZip();
    zip.file("package/hello.txt", "hi");
    zip.file("package/my file.txt", "space");
    await writeZip(archivePath, zip);

    await extractArchive({ archivePath, destDir, timeoutMs: 15_000 });
    const packageDir = await resolvePackedRootDir(destDir);
    await expect(fs.readFile(path.join(packageDir, "hello.txt"), "utf8")).resolves.toBe("hi");
    await expect(fs.readFile(path.join(packageDir, "my file.txt"), "utf8")).resolves.toBe("space");
  });

  it.each([12, 200, 240])("extracts filesystem-admitted %i-byte ZIP basenames", async (length) => {
    const directory = await tempRoot("fs-safe-zip-name-");
    const destDir = path.join(directory, "dest");
    await fs.mkdir(destDir);
    const basename = `${"a".repeat(length - 4)}.txt`;
    const target = path.join(destDir, basename);
    await fs.writeFile(target, "original");
    await expect(fs.readFile(target, "utf8")).resolves.toBe("original");
    const zip = new JSZip().file(basename, "replacement");
    const archivePath = path.join(directory, "fixture.zip");
    await writeZip(archivePath, zip);

    await extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 });

    await expect(fs.readFile(target, "utf8")).resolves.toBe("replacement");
    await expect(fs.readdir(destDir)).resolves.toEqual([basename]);
  });

  it("supports buffer-only ZIP entries while stripping the archive root", async () => {
    const { archivePath, destDir } = await zipFixture("fs-safe-archive-buffer-only-");
    const bytes = await writeZip(archivePath, new JSZip().file("package/hello.txt", "buffer-only"));

    const loaded = await JSZip.loadAsync(bytes);
    const entry = loaded.file("package/hello.txt");
    const prototype = Object.getPrototypeOf(entry) as object;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "nodeStream");
    expect(descriptor).toBeDefined();
    Object.defineProperty(prototype, "nodeStream", { ...descriptor, value: undefined });
    try {
      await extractArchive({
        archivePath,
        destDir,
        kind: "zip",
        stripComponents: 1,
        timeoutMs: 15_000,
      });
    } finally {
      Object.defineProperty(prototype, "nodeStream", descriptor!);
    }
    await expect(fs.readFile(path.join(destDir, "hello.txt"), "utf8")).resolves.toBe(
      "buffer-only",
    );
  });

  it("copies every byte when staging archive input after short writes", async () => {
    const { archivePath, destDir } = await zipFixture("fs-safe-archive-short-write-");
    await writeZip(archivePath, new JSZip().file("package/hello.txt", "hi"));

    const realOpen = fs.open.bind(fs);
    let shortened = false;
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      const flags = Number(args[1]);
      if (!shortened && (flags & fsConstants.O_WRONLY) !== 0) {
        const realWrite = handle.write.bind(handle);
        vi.spyOn(handle, "write").mockImplementation(
          (async (
            buffer: Buffer,
            offset?: number,
            length?: number,
            position?: number | null,
          ) => {
            if (
              !shortened &&
              typeof offset === "number" &&
              typeof length === "number" &&
              length > 1
            ) {
              shortened = true;
              return await realWrite(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
            }
            return await realWrite(buffer, offset, length, position);
          }) as FileHandle["write"],
        );
      }
      return handle;
    });

    try {
      await extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 });
    } finally {
      openSpy.mockRestore();
    }

    expect(shortened).toBe(true);
    await expect(fs.readFile(path.join(destDir, "package", "hello.txt"), "utf8")).resolves.toBe(
      "hi",
    );
  });

  itPosix("preserves executable zip entry modes", async () => {
    const { archivePath, destDir } = await zipFixture("fs-safe-archive-mode-");
    await writeZip(archivePath, new JSZip().file("bin/tool", "#!/bin/sh\n", { unixPermissions: 0o100755 }), "UNIX");

    await extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 });
    const mode = (await fs.stat(path.join(destDir, "bin", "tool"))).mode & 0o777;
    expect(mode).toBe(0o755);
  });

  it("does not truncate existing destination files when zip extraction fails", async () => {
    const { archivePath, destDir } = await zipFixture("fs-safe-archive-fail-");
    await fs.writeFile(path.join(destDir, "keep.txt"), "old-content");

    await writeZip(archivePath, new JSZip().file("keep.txt", "new-content-that-exceeds-the-entry-limit"));

    await expect(
      extractArchive({
        archivePath,
        destDir,
        kind: "zip",
        timeoutMs: 15_000,
        limits: { maxEntryBytes: 4 },
      }),
    ).rejects.toMatchObject({
      code: ARCHIVE_LIMIT_ERROR_CODE.ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT,
    });
    await expect(fs.readFile(path.join(destDir, "keep.txt"), "utf8")).resolves.toBe(
      "old-content",
    );
  });

  it("does not remove existing destination directories when zip extraction fails", async () => {
    const { archivePath, destDir } = await zipFixture("fs-safe-archive-dir-conflict-");
    const conflictDir = path.join(destDir, "conflict");
    await fs.mkdir(conflictDir, { recursive: true });

    await writeZip(archivePath, new JSZip().file("conflict", "file-over-dir"));

    await expect(
      extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 }),
    ).rejects.toBeTruthy();
    await expect(fs.stat(conflictDir)).resolves.toSatisfy((stat) => stat.isDirectory());
  });

  itPosix("rejects zip symlink entries", async () => {
    const { root, archivePath, destDir } = await zipFixture("fs-safe-archive-link-");
    const outsidePath = path.join(root, "outside.txt");
    await fs.writeFile(outsidePath, "outside", "utf8");

    await writeZip(archivePath, new JSZip().file("link.txt", outsidePath, { unixPermissions: 0o120777 }), "UNIX");

    await expect(
      extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 }),
    ).rejects.toThrow("zip entry is a link: link.txt");
    await expect(fs.readdir(destDir)).resolves.toEqual([]);
    await expect(fs.readFile(outsidePath, "utf8")).resolves.toBe("outside");
  });

  itPosix("does not clobber out-of-destination file when parent dir is symlink-rebound", async () => {
    const { root, archivePath, destDir } = await zipFixture("fs-safe-archive-rebind-");
    const outsideDir = path.join(root, "outside");
    const slotDir = path.join(destDir, "slot");
    await fs.mkdir(slotDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    const outsideTarget = path.join(outsideDir, "target.txt");
    await fs.writeFile(outsideTarget, "SAFE", "utf8");

    await writeZip(archivePath, new JSZip().file("slot/target.txt", "owned"));

    const realpath = realpathSync.native;
    let flipped = false;
    vi.spyOn(realpathSync, "native").mockImplementation((filePath) => {
      if (flipped || filePath !== slotDir) return realpath(filePath);
      flipped = true;
      const resolved = realpath(filePath);
      fsSync.rmSync(slotDir, { recursive: true, force: true });
      fsSync.symlinkSync(outsideDir, slotDir);
      return resolved;
    });
    await expect(extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 }))
      .rejects.toMatchObject({ code: "destination-symlink-traversal" } satisfies Partial<ArchiveSecurityError>);
    expect(flipped).toBe(true);
    await expect(fs.readFile(outsideTarget, "utf8")).resolves.toBe("SAFE");
  });

  itPosix("does not cleanup through a swapped zip entry parent before commit", async () => {
    const { root, archivePath, destDir } = await zipFixture("fs-safe-archive-cleanup-race-");
    const outsideDir = path.join(root, "outside");
    const outsideFile = path.join(outsideDir, "payload.txt");
    await fs.mkdir(outsideDir);
    await fs.writeFile(outsideFile, "outside");
    await writeZip(archivePath, new JSZip().file("nested/payload.txt", "inside"));
    const realMkdir = fs.mkdir.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
      const candidate = String(args[0]);
      if (!swapped && path.basename(candidate) === "nested" && await fs.lstat(candidate).then(() => true, () => false)) {
        swapped = true;
        await fs.rename(candidate, path.join(path.dirname(candidate), "nested-real"));
        await fs.symlink(outsideDir, candidate, "dir");
      }
      return await realMkdir(...args);
    });

    await expect(extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 }))
      .rejects.toBeTruthy();
    expect(swapped).toBe(true);
    await expect(fs.readFile(outsideFile, "utf8")).resolves.toBe("outside");
  });

  itPosix("rejects zip extraction when a hardlink appears after write", async () => {
    const { root, archivePath, destDir } = await zipFixture("fs-safe-archive-hardlink-");
    const outsideDir = path.join(root, "outside");
    const outsideAlias = path.join(outsideDir, "payload.bin");
    const extractedPath = path.join(destDir, "package", "payload.bin");
    await fs.mkdir(outsideDir, { recursive: true });
    const extractedRealPath = path.join(await fs.realpath(destDir), "package", "payload.bin");

    await writeZip(archivePath, new JSZip().file("package/payload.bin", "owned"));

    const realLstat = fsSync.lstatSync.bind(fsSync);
    let linked = false;
    const lstatSpy = vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      if (!linked && String(args[0]) === extractedRealPath) {
        fsSync.linkSync(extractedRealPath, outsideAlias);
        linked = true;
      }
      return realLstat(...args);
    });

    try {
      await expect(
        extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 }),
      ).rejects.toMatchObject({
        code: "destination-symlink-traversal",
      } satisfies Partial<ArchiveSecurityError>);
    } finally {
      lstatSpy.mockRestore();
    }

    await expect(fs.readFile(outsideAlias, "utf8")).resolves.toBe("owned");
    await expect(fs.readFile(extractedPath, "utf8")).resolves.toBe("owned");
    expect((await fs.stat(extractedPath)).nlink).toBe(2);
  });

  itPosix("pins the archive file before extraction", async () => {
    const { root, archivePath, destDir } = await zipFixture("fs-safe-archive-input-race-");
    const replacementPath = path.join(root, "replacement.zip");

    await writeZip(archivePath, new JSZip().file("safe.txt", "safe"));
    await writeZip(replacementPath, new JSZip().file("owned.txt", "owned"));

    const realLstat = fsSync.lstatSync.bind(fsSync);
    let swapped = false;
    const lstatSpy = vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stat = realLstat(...args);
      if (!swapped && String(args[0]) === archivePath) {
        swapped = true;
        fsSync.renameSync(replacementPath, archivePath);
      }
      return stat;
    });

    try {
      await expect(
        extractArchive({ archivePath, destDir, kind: "zip", timeoutMs: 15_000 }),
      ).rejects.toThrow("archive changed during validation");
    } finally {
      lstatSpy.mockRestore();
    }
    await expect(fs.readdir(destDir)).resolves.toEqual([]);
  });
});

describe("temp file targets", () => {
  it("sanitizes file names and cleans target directories", async () => {
    const root = await tempRoot("fs-safe-temp-target-");
    expect(sanitizeTempFileName("../bad name?.txt")).toBe("bad-name-.txt");
    expect(
      buildRandomTempFilePath({
        rootDir: root,
        prefix: "demo!",
        extension: "txt",
        now: 123,
        uuid: "abc",
      }),
    ).toBe(path.join(root, "demo-123-abc.txt"));

    let targetDir = "";
    await withTempFile(
      { rootDir: root, prefix: "download", fileName: "../x.txt" },
      async (filePath) => {
        targetDir = path.dirname(filePath);
        await fs.writeFile(filePath, "ok", "utf8");
        await expect(fs.readFile(filePath, "utf8")).resolves.toBe("ok");
      },
    );
    await expect(fs.stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("creates explicit temp file targets", async () => {
    const root = await tempRoot("fs-safe-temp-target-");
    const target = await tempFile({ rootDir: root, prefix: "download" });
    expect(target.file("other.txt")).toBe(path.join(target.dir, "other.txt"));
    await fs.writeFile(target.path, "ok", "utf8");
    await target.cleanup();
    await expect(fs.stat(target.dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("disposes explicit temp file targets", async () => {
    const root = await tempRoot("fs-safe-temp-target-");
    let dir = "";
    {
      await using target = await tempFile({ rootDir: root, prefix: "download" });
      dir = target.dir;
      await fs.writeFile(target.path, "ok", "utf8");
    }
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
