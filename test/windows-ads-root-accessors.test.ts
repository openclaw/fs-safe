import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRootPath, resolveRootPathSync } from "../src/root-path.js";
import { realpathSync } from "../src/realpath.js";
import { openLocalFileSafely, root } from "../src/root.js";
import {
  ensureDirectoryWithinRoot,
  resolveExistingPathsWithinRoot,
  resolvePathWithinRoot,
  resolvePathsWithinRoot,
  resolveWritablePathWithinRoot,
} from "../src/root-paths.js";
import { aliasError } from "./helpers/windows-alias.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();
afterEach(() => vi.restoreAllMocks());

function once<T>(value: T): { get(): T; reads(): number } {
  let count = 0;
  return {
    get() {
      count += 1;
      if (count > 1) throw new Error("pathname getter read more than once");
      return value;
    },
    reads: () => count,
  };
}

describe("owned root pathname inputs", () => {
  it("retains the admitted local-file pathname through open", async () => {
    const rootDir = await tempRoot("fs-safe-local-open-accessor-");
    const filePath = path.join(rootDir, "payload.txt");
    const aliasedPath = `${filePath}:hidden`;
    await fs.writeFile(filePath, "first");
    let reads = 0;
    let opened: Awaited<ReturnType<typeof openLocalFileSafely>> | undefined;
    try {
      opened = await openLocalFileSafely({
        get filePath() {
          reads += 1;
          return reads === 1 ? filePath : aliasedPath;
        },
      });
      expect(reads).toBe(1);
      await expect(opened.handle.readFile("utf8")).resolves.toBe("first");
    } finally {
      await opened?.handle.close().catch(() => undefined);
    }
  });

  it("captures direct root-resolution pathname getters once", async () => {
    const rootDir = await tempRoot("fs-safe-root-accessor-");
    for (const resolve of [resolveRootPath, resolveRootPathSync] as const) {
      const rootPath = once(rootDir);
      const absolutePath = once(path.join(rootDir, "missing.txt"));
      const rootCanonicalPath = once(rootDir);
      const params = {
        get rootPath() { return rootPath.get(); },
        get absolutePath() { return absolutePath.get(); },
        get rootCanonicalPath() { return rootCanonicalPath.get(); },
        boundaryLabel: "workspace",
      } as Parameters<typeof resolveRootPath>[0];

      await resolve(params);
      expect([rootPath.reads(), absolutePath.reads(), rootCanonicalPath.reads()])
        .toEqual([1, 1, 1]);
    }
  });

  it("retains owned lexical and asynchronous path-scope inputs", async () => {
    const rootDir = await tempRoot("fs-safe-scope-accessor-");
    function scope(name: string) {
      const directory = once(rootDir);
      const requested = once(name);
      const fallback = once("default.txt");
      const params = {
        get rootDir() { return directory.get(); },
        get requestedPath() { return requested.get(); },
        get defaultFileName() { return fallback.get(); },
        scopeLabel: "workspace",
      };
      return { params, reads: () => [directory.reads(), requested.reads(), fallback.reads()] };
    }
    const lexical = scope("child.txt");
    expect(resolvePathWithinRoot(lexical.params)).toMatchObject({ ok: true });
    expect(lexical.reads()).toEqual([1, 1, 1]);
    const writable = scope("pending.txt");
    await expect(resolveWritablePathWithinRoot(writable.params)).resolves.toMatchObject({ ok: true });
    expect(writable.reads()).toEqual([1, 1, 1]);

    const existingRoot = once(rootDir);
    const requestedPaths = once(["missing.txt"]);
    await expect(resolveExistingPathsWithinRoot({
      get rootDir() { return existingRoot.get(); },
      get requestedPaths() { return requestedPaths.get(); },
      scopeLabel: "workspace",
    })).resolves.toMatchObject({ ok: true });
    expect([existingRoot.reads(), requestedPaths.reads()]).toEqual([1, 1]);
  });

  it("owns path collections and directory-creation inputs", async () => {
    const rootDir = await tempRoot("fs-safe-path-list-accessor-");
    let rootReads = 0;
    const list = once(["one.txt", "two.txt"]);
    expect(resolvePathsWithinRoot({
      get rootDir() {
        rootReads += 1;
        return rootDir;
      },
      get requestedPaths() { return list.get(); },
      scopeLabel: "workspace",
    })).toMatchObject({ ok: true });
    expect([rootReads, list.reads()]).toEqual([2, 1]);

    const directoryRoot = once(rootDir);
    const directoryPath = once("nested");
    await expect(ensureDirectoryWithinRoot({
      get rootDir() { return directoryRoot.get(); },
      get requestedPath() { return directoryPath.get(); },
      scopeLabel: "workspace",
    })).resolves.toMatchObject({ ok: true });
    expect([directoryRoot.reads(), directoryPath.reads()]).toEqual([1, 1]);
  });

  it.skipIf(process.platform !== "win32")(
    "treats a canonical namespace alias as invalid instead of missing",
    async () => {
      const rootDir = await tempRoot("fs-safe-root-real-alias-");
      vi.spyOn(fsSync.realpathSync, "native").mockReturnValue(`${rootDir}:payload`);
      await expect(resolveExistingPathsWithinRoot({
        rootDir,
        requestedPaths: ["missing.txt"],
        scopeLabel: "workspace",
      })).resolves.toEqual({
        ok: false,
        error: "Invalid path: must stay within workspace",
      });
    },
  );
});

describe.skipIf(process.platform !== "win32")("Windows Root.entries path admission", () => {
  it("rejects raw stream and index aliases before directory enumeration", async () => {
    const rootDir = await tempRoot("fs-safe-entries-ads-");
    await fs.mkdir(path.join(rootDir, "child"));
    const scoped = await root(rootDir);
    const opendir = vi.spyOn(fs, "opendir");
    for (const relativePath of ["child:stream", "child::$INDEX_ALLOCATION"]) {
      const pending = Promise.resolve().then(async () =>
        await scoped.entries(relativePath).next());
      await expect(pending).rejects.toMatchObject(aliasError);
    }
    expect(opendir).not.toHaveBeenCalled();
  });

  it("rejects a canonical stream alias before directory enumeration", async () => {
    const rootDir = await tempRoot("fs-safe-entries-canonical-");
    const directory = path.join(rootDir, "child");
    await fs.mkdir(directory);
    const scoped = await root(rootDir);
    const nativeRealpath = realpathSync.native.bind(realpathSync);
    const canonicalDirectory = nativeRealpath(directory);
    const canonicalize = vi.spyOn(realpathSync, "native")
      .mockImplementation((candidate) => {
        const canonical = nativeRealpath(candidate);
        return canonical.toLowerCase() === canonicalDirectory.toLowerCase()
          ? `${canonical}:stream`
          : canonical;
      });
    const opendir = vi.spyOn(fs, "opendir");

    await expect(scoped.entries("child").next()).rejects.toMatchObject(aliasError);
    expect(canonicalize.mock.calls.some(([candidate]) =>
      nativeRealpath(candidate).toLowerCase() === canonicalDirectory.toLowerCase())).toBe(true);
    expect(opendir).not.toHaveBeenCalled();
  });
});
