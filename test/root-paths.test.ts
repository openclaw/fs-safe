import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import { readLocalFileFromRoots, resolveLocalPathFromRootsSync } from "../src/local-roots.js";
import {
  ensureDirectoryWithinRoot,
  pathScope,
  resolveExistingPathsWithinRoot,
  resolvePathWithinRoot,
  resolveStrictExistingPathsWithinRoot,
  resolveWritablePathWithinRoot,
} from "../src/root-paths.js";

const { tempRoot } = useTempDirs();
const scopeLabel = "uploads directory";
const label = "media roots";

async function uploads() {
  const baseDir = await tempRoot("fs-root-paths-");
  const rootDir = path.join(baseDir, "uploads");
  await fs.mkdir(rootDir);
  return { baseDir, rootDir };
}

async function uploadedFile() {
  const { baseDir, rootDir } = await uploads();
  const filePath = path.join(rootDir, "ok.txt");
  await fs.writeFile(filePath, "ok");
  return { baseDir, rootDir, filePath };
}

async function escapingLink() {
  const { baseDir, rootDir } = await uploads();
  const outside = path.join(baseDir, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.txt"), "secret");
  await fs.symlink(outside, path.join(rootDir, "alias"));
  return rootDir;
}

describe("root path list helpers", () => {
  it("creates a root-scoped helper with shorter method names", async () => {
    const { rootDir } = await uploads();
    const scope = pathScope(rootDir, { label: scopeLabel });
    const filePath = path.join(rootDir, "ok.txt");
    await fs.writeFile(filePath, "ok");
    await expect(scope.files(["ok.txt"])).resolves.toEqual({ ok: true, paths: [await fs.realpath(filePath)] });
    await expect(scope.writable(" ", { defaultName: "fallback.txt" })).resolves.toEqual({
      ok: true, path: path.join(rootDir, "fallback.txt"),
    });
  });

  it("accepts existing files under the root", async () => {
    const { rootDir, filePath } = await uploadedFile();
    const result = await resolveExistingPathsWithinRoot({ rootDir, scopeLabel, requestedPaths: [filePath] });
    expect(result).toMatchObject({ ok: true, paths: [await fs.realpath(filePath)] });
  });

  it("keeps lexical in-root paths when missing fallbacks are allowed", async () => {
    const { rootDir } = await uploads();
    const result = await resolveExistingPathsWithinRoot({ rootDir, scopeLabel, requestedPaths: ["missing.txt"] });
    expect(result).toEqual({ ok: true, paths: [path.join(rootDir, "missing.txt")] });
  });

  it("rejects missing files in strict mode", async () => {
    const { rootDir } = await uploads();
    const result = await resolveStrictExistingPathsWithinRoot({ rootDir, scopeLabel, requestedPaths: ["missing.txt"] });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(scopeLabel) });
  });

  itPosix("rejects symlink escapes", async () => {
    const rootDir = await escapingLink();
    const result = await resolveExistingPathsWithinRoot({ rootDir, scopeLabel, requestedPaths: ["alias/secret.txt"] });
    expect(result).toEqual({ ok: false, error: "File is outside uploads directory" });
  });

  it("uses a default file name for blank writable paths", async () => {
    const { rootDir } = await uploads();
    const result = await resolveWritablePathWithinRoot({
      rootDir, scopeLabel, requestedPath: " ", defaultFileName: "fallback.txt",
    });
    expect(result).toEqual({ ok: true, path: path.join(rootDir, "fallback.txt") });
  });

  it("rejects escaping default names for blank scoped paths", async () => {
    const { rootDir } = await uploads();
    const blank = { rootDir, scopeLabel, requestedPath: " " };
    const error = { ok: false, error: "Invalid path: must stay within uploads directory" };
    expect(resolvePathWithinRoot({ ...blank, defaultFileName: "../escape.txt" })).toEqual(error);
    await expect(ensureDirectoryWithinRoot({ ...blank, defaultDirName: "../escape" })).resolves.toEqual(error);
  });

  it("rejects root-level path aliases", () => {
    expect(resolvePathWithinRoot({ rootDir: "/tmp/uploads", requestedPath: ".", scopeLabel }).ok).toBe(false);
  });
});

describe("local roots helpers", () => {
  it("reads a regular file from one configured root", async () => {
    const { rootDir, filePath } = await uploadedFile();
    const result = await readLocalFileFromRoots({ filePath, roots: [rootDir], label });
    expect(result?.buffer.toString("utf8")).toBe("ok");
    expect(result?.realPath).toBe(await fs.realpath(filePath));
    expect(result?.root).toBe(await fs.realpath(rootDir));
  });

  itPosix("rejects symlink escapes while reading", async () => {
    const rootDir = await escapingLink();
    const filePath = path.join(rootDir, "alias", "secret.txt");
    await expect(readLocalFileFromRoots({ filePath, roots: [rootDir], label })).resolves.toBeNull();
  });

  itPosix("canonicalizes configured symlink roots for sync resolution and async reads", async () => {
    const { baseDir, rootDir, filePath } = await uploadedFile();
    const alias = path.join(baseDir, "uploads-alias");
    await fs.symlink(rootDir, alias, "dir");
    const input = { filePath: realpathSync(filePath), roots: [alias], label };
    expect(resolveLocalPathFromRootsSync({ ...input, requireFile: true }))
      .toEqual({ path: input.filePath, root: realpathSync(rootDir) });
    const read = await readLocalFileFromRoots(input);
    expect(read?.buffer.toString("utf8")).toBe("ok");
    expect(read?.root).toBe(realpathSync(rootDir));
  });

  it("accepts case-insensitive file URL schemes for candidates and roots", async () => {
    const { rootDir, filePath } = await uploadedFile();
    const url = (file: string) => pathToFileURL(file).href.replace(/^file:/u, "FILE:");
    const input = { filePath: url(filePath), roots: [url(rootDir)] };
    expect(resolveLocalPathFromRootsSync({ ...input, requireFile: true }))
      .toEqual({ path: realpathSync(filePath), root: realpathSync(rootDir) });
    await expect(readLocalFileFromRoots(input)).resolves.toMatchObject({ buffer: Buffer.from("ok") });
  });

  it("validates every configured root before using an earlier match", async () => {
    const { rootDir, filePath } = await uploadedFile();
    const input = { filePath, roots: [rootDir, "relative-root"], label };
    const error = /media roots entries must be absolute/u;
    expect(() => resolveLocalPathFromRootsSync(input)).toThrow(error);
    await expect(readLocalFileFromRoots(input)).rejects.toThrow(error);
  });

  it("resolves existing and missing paths only when canonicalized inside a root", async () => {
    const { baseDir, rootDir, filePath } = await uploadedFile();
    const scope = { roots: [rootDir], label };
    // Windows sync and async realpath can disagree on short-name spelling.
    const root = realpathSync(rootDir);
    expect(resolveLocalPathFromRootsSync({ ...scope, filePath, requireFile: true }))
      .toEqual({ path: realpathSync(filePath), root });
    const missing = (filePath: string) => resolveLocalPathFromRootsSync({ ...scope, filePath, allowMissing: true });
    expect(missing(path.join(rootDir, "new", "later.txt"))?.path).toBe(path.join(root, "new", "later.txt"));
    expect(missing(path.join(baseDir, "outside.txt"))).toBeNull();
  });
});
