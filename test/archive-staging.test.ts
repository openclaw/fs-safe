import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import {
  assertDirectoryIdentityGuard,
  createArchiveSymlinkTraversalError,
  prepareArchiveDestinationGuard,
  prepareArchiveDestinationDir,
  prepareArchiveOutputPath,
  withStagedArchiveDestination,
} from "../src/archive-staging.js";
import { mergeExtractedTreeIntoDestination } from "../src/archive-merge.js";
import { ArchiveSecurityError } from "../src/archive-errors.js";
import { isPathInside } from "../src/path.js";
import { rootFromDirectoryGuard } from "../src/root-impl.js";

const { tempRoot } = useTempDirs();

async function destination(prefix = "fs-safe-archive-staging-") {
  const rootDir = await tempRoot(prefix);
  const destDir = path.join(rootDir, "dest");
  await fs.mkdir(destDir);
  return { rootDir, destDir };
}

const traversal = { code: "destination-symlink-traversal" } satisfies Partial<ArchiveSecurityError>;

describe("archive-staging helpers", () => {
  it("accepts real destination directories and returns their real path", async () => {
    const { destDir } = await destination();
    await expect(prepareArchiveDestinationDir(destDir)).resolves.toBe(await fs.realpath(destDir));
  });

  it("retains lossless destination identity in the internal guard", async () => {
    const { destDir } = await destination();
    const guard = await prepareArchiveDestinationGuard(destDir);

    expect(guard.realPath).toBe(await fs.realpath(destDir));
    expect(typeof guard.stat.dev).toBe("bigint");
    expect(typeof guard.stat.ino).toBe("bigint");
  });

  it("binds the publication Root to the admitted destination identity", async () => {
    const { rootDir, destDir } = await destination();
    const admittedDir = path.join(rootDir, "admitted");
    const guard = await prepareArchiveDestinationGuard(destDir);

    await fs.rename(destDir, admittedDir);
    await fs.mkdir(destDir);

    const targetRoot = rootFromDirectoryGuard(guard);
    await expect(targetRoot.stat(".")).rejects.toMatchObject({ code: "path-mismatch" });
    expect(() => assertDirectoryIdentityGuard(guard)).toThrow(expect.objectContaining(traversal));
  });

  it("normalizes a disappeared admitted destination as a traversal race", async () => {
    const { rootDir, destDir } = await destination();
    const admittedDir = path.join(rootDir, "admitted");
    const guard = await prepareArchiveDestinationGuard(destDir);

    await fs.rename(destDir, admittedDir);

    expect(() => assertDirectoryIdentityGuard(guard)).toThrow(expect.objectContaining(traversal));
  });

  itPosix("rejects symlink and non-directory archive destinations", async () => {
    const rootDir = await tempRoot("fs-safe-archive-staging-");
    const realDestDir = path.join(rootDir, "real-dest");
    const symlinkDestDir = path.join(rootDir, "dest-link");
    const fileDest = path.join(rootDir, "dest.txt");
    await fs.mkdir(realDestDir, { recursive: true });
    await fs.symlink(realDestDir, symlinkDestDir);
    await fs.writeFile(fileDest, "nope", "utf8");

    await expect(prepareArchiveDestinationDir(symlinkDestDir)).rejects.toMatchObject({
      code: "destination-symlink",
    } satisfies Partial<ArchiveSecurityError>);
    await expect(prepareArchiveDestinationDir(fileDest)).rejects.toMatchObject({
      code: "destination-not-directory",
    } satisfies Partial<ArchiveSecurityError>);
  });

  it("creates in-destination parent directories for file outputs", async () => {
    const { destDir } = await destination();
    const destinationRealDir = await prepareArchiveDestinationDir(destDir);
    const outPath = path.join(destDir, "nested", "payload.txt");

    await expect(
      prepareArchiveOutputPath({
        destinationDir: destDir,
        destinationRealDir,
        relPath: "nested/payload.txt",
        outPath,
        originalPath: "nested/payload.txt",
        isDirectory: false,
      }),
    ).resolves.toBeUndefined();

    await expect(fs.stat(path.dirname(outPath))).resolves.toMatchObject({
      isDirectory: expect.any(Function),
    });
  });

  itPosix("rejects output paths that traverse a destination symlink", async () => {
    const { rootDir, destDir } = await destination();
    const outsideDir = path.join(rootDir, "outside");
    const linkDir = path.join(destDir, "escape");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, linkDir);
    const destinationRealDir = await prepareArchiveDestinationDir(destDir);

    await expect(
      prepareArchiveOutputPath({
        destinationDir: destDir,
        destinationRealDir,
        relPath: "escape/payload.txt",
        outPath: path.join(linkDir, "payload.txt"),
        originalPath: "escape/payload.txt",
        isDirectory: false,
      }),
    ).rejects.toMatchObject(traversal);
  });

  it("cleans up staged archive directories after success and failure", async () => {
    const { destDir } = await destination();
    const destinationRealDir = await prepareArchiveDestinationDir(destDir);
    let successStage = "";

    await withStagedArchiveDestination({
      destinationRealDir,
      run: async (stagingDir) => {
        successStage = stagingDir;
        expect(isPathInside(destinationRealDir, stagingDir)).toBe(false);
        await fs.writeFile(path.join(stagingDir, "payload.txt"), "ok", "utf8");
      },
    });
    await expect(fs.stat(successStage)).rejects.toMatchObject({ code: "ENOENT" });

    let failureStage = "";
    await expect(
      withStagedArchiveDestination({
        destinationRealDir,
        run: async (stagingDir) => {
          failureStage = stagingDir;
          expect(isPathInside(destinationRealDir, stagingDir)).toBe(false);
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    await expect(fs.stat(failureStage)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects archive staging prefixes that escape the temp root", async () => {
    const { destDir } = await destination("fs-safe-archive-staging-prefix-");
    const destinationRealDir = await prepareArchiveDestinationDir(destDir);
    let called = false;

    await expect(
      withStagedArchiveDestination({
        destinationRealDir,
        stagingDirPrefix: "../escape-",
        run: async () => {
          called = true;
        },
      }),
    ).rejects.toThrow("archive staging prefix must be a single path segment");

    expect(called).toBe(false);
  });

  itPosix("merges staged trees and rejects symlink entries from the source", async () => {
    const { rootDir, destDir } = await destination();
    const sourceDir = path.join(rootDir, "source");
    const sourceNestedDir = path.join(sourceDir, "nested");
    const outsideDir = path.join(rootDir, "outside");
    await fs.mkdir(sourceNestedDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(sourceNestedDir, "payload.txt"), "hi", "utf8");

    const destinationRealDir = await prepareArchiveDestinationDir(destDir);
    const merge = () => mergeExtractedTreeIntoDestination({ sourceDir, destinationDir: destDir, destinationRealDir });
    await merge();
    await expect(
      fs.readFile(path.join(destDir, "nested", "payload.txt"), "utf8"),
    ).resolves.toBe("hi");

    await fs.symlink(outsideDir, path.join(sourceDir, "escape"));
    await expect(merge()).rejects.toMatchObject(traversal);
  });

  itPosix("reports dangling staged symlinks as archive security errors", async () => {
    const { rootDir, destDir } = await destination("fs-safe-archive-staging-dangling-");
    const sourceDir = path.join(rootDir, "source");
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.symlink(path.join(rootDir, "missing"), path.join(sourceDir, "dangling"));

    await expect(
      mergeExtractedTreeIntoDestination({
        sourceDir,
        destinationDir: destDir,
        destinationRealDir: await prepareArchiveDestinationDir(destDir),
      }),
    ).rejects.toMatchObject(traversal);
  });

  it("builds a typed archive symlink traversal error", () => {
    const error = createArchiveSymlinkTraversalError("nested/payload.txt");
    expect(error).toBeInstanceOf(ArchiveSecurityError);
    expect(error.code).toBe("destination-symlink-traversal");
    expect(error.message).toContain("nested/payload.txt");
  });
});
