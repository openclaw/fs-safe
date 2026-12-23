import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { root } from "../src/root.js";
import { resolveRootPath, resolveRootPathSync } from "../src/root-path.js";
import { root as openRoot } from "../src/index.js";
import { expectFsSafeError } from "./helpers/security.js";
import { useRealTempDirs, useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const { tempRoot: rawTempRoot } = useTempDirs();
afterEach(() => vi.unstubAllEnvs());

const directoryLinkType = process.platform === "win32" ? "junction" : "dir";
const traversal = ["link", "..", "value"].join(path.sep);

async function fixture() {
  const dir = await tempRoot("fs-safe-canonical-read-");
  await fs.mkdir(path.join(dir, "deep", "dir"), { recursive: true });
  await fs.writeFile(path.join(dir, "deep", "value"), "canonical bytes");
  await fs.writeFile(path.join(dir, "value"), "lexical bytes");
  await fs.symlink(path.join(dir, "deep", "dir"), path.join(dir, "link"),
    directoryLinkType);
  return { dir, scoped: await root(dir) };
}

it.each(["readText", "readAbsolute relative", "readAbsolute absolute", "open", "resolve"])(
  "%s follows symlinks before resolving subsequent parent components",
  async method => {
    const { dir, scoped } = await fixture();
    const absolute = `${dir}${path.sep}${traversal}`;
    const options = { symlinks: "follow-within-root" as const };
    const expected = "canonical bytes";
    if (process.platform !== "win32") expect(await fs.readFile(absolute, "utf8")).toBe(expected);
    if (method === "resolve") {
      expect(await scoped.resolve(traversal)).toBe(path.join(dir, "deep", "value"));
    } else if (method === "open") {
      const opened = await scoped.open(traversal, options);
      try { expect(await opened.handle.readFile("utf8")).toBe(expected); }
      finally { await opened.handle.close(); }
    } else if (method === "readText") {
      expect(await scoped.readText(traversal, options)).toBe(expected);
    } else {
      const read = await scoped.readAbsolute(method.endsWith("absolute") ? absolute : traversal, options);
      expect(read.buffer.toString("utf8")).toBe(expected);
    }
  },
);

it("retains symlink rejection for readAbsolute spellings containing parent components", async () => {
  const { dir, scoped } = await fixture();
  for (const input of [traversal, `${dir}${path.sep}${traversal}`]) {
    await expect(scoped.readAbsolute(input)).rejects.toMatchObject({ code: "symlink" });
  }
});

it.each(["readText", "readAbsolute"] as const)("%s preserves traversal after home expansion", async method => {
  const { dir, scoped } = await fixture();
  vi.stubEnv("HOME", dir);
  const relative = `~${path.sep}${traversal}`;
  const result = await scoped[method](relative, { symlinks: "follow-within-root" });
  expect(typeof result === "string" ? result : result.buffer.toString("utf8")).toBe("canonical bytes");
  await expect(scoped[method](relative)).rejects.toMatchObject({ code: "symlink" });
});

it("preserves raw parent components through both spellings of an aliased root", async () => {
  const { dir } = await fixture();
  const alias = path.join(await tempRoot("fs-safe-read-root-alias-"), "alias");
  await fs.symlink(dir, alias, directoryLinkType);
  const scoped = await root(alias);
  for (const spelling of [alias, dir]) {
    const read = await scoped.readAbsolute(`${spelling}${path.sep}${traversal}`, {
      symlinks: "follow-within-root",
    });
    expect(read.buffer.toString("utf8")).toBe("canonical bytes");
  }
});

it("accepts redundant separators after an absolute root prefix", async () => {
  const { dir, scoped } = await fixture();
  const read = await scoped.readAbsolute(`${dir}${path.sep}${path.sep}value`);
  expect(read.buffer.toString("utf8")).toBe("lexical bytes");
});

it("preserves traversal after an absolute spelling re-enters the root", async () => {
  const { dir, scoped } = await fixture();
  const sibling = await tempRoot("fs-safe-read-entry-prefix-");
  expect(path.dirname(sibling)).toBe(path.dirname(dir));
  const raw = `${sibling}${path.sep}..${path.sep}${path.basename(dir)}${path.sep}${traversal}`;
  const read = await scoped.readAbsolute(raw, { symlinks: "follow-within-root" });
  expect(read.buffer.toString("utf8")).toBe("canonical bytes");
  await expect(scoped.readAbsolute(raw)).rejects.toMatchObject({ code: "symlink" });
});

it("retains the rejection policy for an external symlink before root re-entry", async () => {
  const { dir, scoped } = await fixture();
  const prefix = await tempRoot("fs-safe-external-entry-alias-");
  await fs.symlink(path.join(dir, "deep", "dir"), path.join(prefix, "alias"),
    directoryLinkType);
  await fs.mkdir(path.join(dir, path.basename(dir)));
  await fs.writeFile(path.join(dir, path.basename(dir), "value"), "external alias bytes");
  const raw = `${prefix}${path.sep}alias${path.sep}..${path.sep}..${path.sep}${path.basename(dir)}${path.sep}value`;
  await expect(scoped.readAbsolute(raw)).rejects.toMatchObject({ code: "symlink" });
  const read = await scoped.readAbsolute(raw, { symlinks: "follow-within-root" });
  expect(read.buffer.toString("utf8")).toBe("external alias bytes");
});

it("rejects an outside symlink detour before root re-entry", async () => {
  const base = await tempRoot("fs-safe-outside-prefix-detour-");
  const dir = path.join(base, "root"), prefix = path.join(base, "prefix");
  const outside = path.join(base, "outside", "deep");
  await fs.mkdir(dir);
  await fs.mkdir(prefix);
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(dir, "value"), "inside bytes");
  await fs.symlink(outside, path.join(prefix, "alias"), directoryLinkType);
  const raw = `${prefix}${path.sep}alias${path.sep}..${path.sep}..${path.sep}root${path.sep}value`;
  const scoped = await root(dir);
  await expect(scoped.readAbsolute(raw, { symlinks: "follow-within-root" })).rejects.toMatchObject({ code: "outside-workspace" });
  const params = { rootPath: dir, absolutePath: raw, boundaryLabel: "fixture" };
  await expect(resolveRootPath(params)).rejects.toMatchObject({ code: "outside-workspace" });
  expect(() => resolveRootPathSync(params)).toThrowError(expect.objectContaining({ code: "outside-workspace" }));
});

it("accepts an alias for the trusted root ancestry", async () => {
  const base = await tempRoot("fs-safe-root-ancestor-alias-");
  const dir = path.join(base, "root"), alias = path.join(base, "ancestor-alias");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "value"), "inside bytes");
  await fs.symlink(base, alias, directoryLinkType);
  const params = { rootPath: dir, absolutePath: path.join(alias, "root", "value"), boundaryLabel: "fixture" };
  expect((await resolveRootPath(params)).canonicalPath).toBe(path.join(dir, "value"));
  expect(resolveRootPathSync(params).canonicalPath).toBe(path.join(dir, "value"));
});

it.each(["async", "sync"])("%s resolution resumes inspection after a missing prefix is canceled", async mode => {
  const { dir } = await fixture();
  const params = { rootPath: dir, absolutePath: `${dir}${path.sep}missing${path.sep}..${path.sep}${traversal}`, boundaryLabel: "fixture" };
  const resolved = mode === "async" ? await resolveRootPath(params) : resolveRootPathSync(params);
  expect(resolved.canonicalPath).toBe(path.join(dir, "deep", "value"));
  const outside = await tempRoot("fs-safe-canonical-outside-");
  await fs.writeFile(path.join(outside, "secret"), "outside bytes");
  await fs.symlink(outside, path.join(dir, "outside"), directoryLinkType);
  const escape = { ...params, absolutePath: `${dir}${path.sep}missing${path.sep}..${path.sep}outside${path.sep}secret` };
  if (mode === "async") await expect(resolveRootPath(escape)).rejects.toThrow("Symlink escapes");
  else expect(() => resolveRootPathSync(escape)).toThrow("Symlink escapes");
});

it.each(["async", "sync"])("%s resolution preserves symlink parents after an outside root alias", async mode => {
  const { dir } = await fixture();
  const alias = path.join(await tempRoot("fs-safe-outside-read-alias-"), "alias");
  await fs.symlink(dir, alias, directoryLinkType);
  const raw = `${alias}${path.sep}${traversal}`;
  const params = { rootPath: dir, absolutePath: raw, boundaryLabel: "fixture" };
  const resolved = mode === "async" ? await resolveRootPath(params) : resolveRootPathSync(params);
  expect(resolved.absolutePath).toBe(path.resolve(raw));
  expect(resolved.canonicalPath).toBe(path.join(dir, "deep", "value"));
  if (mode === "async") await expect(resolveRootPath({ ...params, rejectSymlinks: true })).rejects.toMatchObject({ code: "symlink" });
  else expect(() => resolveRootPathSync({ ...params, rejectSymlinks: true })).toThrowError(expect.objectContaining({ code: "symlink" }));
});

describe("Root absolute reads through configured aliases", () => {
  it("accepts configured and canonical in-root spellings", async () => {
    const container = await rawTempRoot("fs-safe-reader-root-alias-");
    const canonicalRoot = path.join(container, "canonical");
    const rootAlias = path.join(container, "alias");
    const outsidePath = path.join(container, "outside.txt");
    const nestedRoot = path.join(canonicalRoot, "nested");
    const nestedAlias = path.join(canonicalRoot, "nested-alias");
    await fs.mkdir(canonicalRoot);
    await fs.mkdir(nestedRoot);
    await fs.writeFile(path.join(canonicalRoot, "value.txt"), "inside");
    await fs.writeFile(path.join(nestedRoot, "value.txt"), "nested");
    await fs.writeFile(outsidePath, "outside");
    await fs.symlink(canonicalRoot, rootAlias, directoryLinkType);
    await fs.symlink(nestedRoot, nestedAlias, directoryLinkType);

    const root = await openRoot(rootAlias);
    const configuredPath = path.join(root.rootDir, "value.txt");
    const canonicalPath = path.join(root.rootReal, "value.txt");
    const canonicalAliasPath = path.join(root.rootReal, "nested-alias", "value.txt");

    expect(root.rootDir).not.toBe(root.rootReal);
    for (const input of [configuredPath, canonicalPath]) {
      await expect(root.readAbsolute(input)).resolves.toMatchObject({ buffer: Buffer.from("inside") });
    }
    for (const input of [configuredPath, canonicalPath]) {
      await expect(root.reader()(input)).resolves.toEqual(Buffer.from("inside"));
    }
    await expect(root.readText(canonicalPath)).resolves.toBe("inside");

    await expectFsSafeError(root.readAbsolute(canonicalAliasPath), "symlink");
    await expect(
      root.readAbsolute(canonicalAliasPath, { symlinks: "follow-within-root" }),
    ).resolves.toMatchObject({ buffer: Buffer.from("nested") });
    await expect(
      root.reader({ symlinks: "follow-within-root" })(canonicalAliasPath),
    ).resolves.toEqual(Buffer.from("nested"));

    await expectFsSafeError(root.readAbsolute(outsidePath), "outside-workspace");
    await expectFsSafeError(root.reader()(outsidePath), "outside-workspace");
  });
});
