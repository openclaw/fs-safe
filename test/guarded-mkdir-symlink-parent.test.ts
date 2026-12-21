import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import { FsSafeError } from "../src/errors.js";
import { mkdirPathComponentsWithGuards } from "../src/guarded-mkdir.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { root } from "../src/root.js";
import { resolveWindowsSystemCommand } from "../src/windows-command.js";

const { tempRoot } = useTempDirs();
afterEach(() => configureFsSafeNative({ mode: "auto" }));

async function ancestorAliasFixture(prefix: string) {
  const container = await tempRoot(prefix);
  const realAncestor = path.join(container, "real-ancestor");
  const aliasAncestor = path.join(container, "ancestor-alias");
  const rootCanonical = path.join(realAncestor, "Root");
  await fs.mkdir(rootCanonical, { recursive: true });
  await fs.symlink(realAncestor, aliasAncestor, process.platform === "win32" ? "junction" : "dir");
  const rootAlias = path.join(aliasAncestor, "Root");
  const identity = await fs.lstat(rootAlias, { bigint: true });
  return {
    aliasAncestor,
    identity: { dev: identity.dev, ino: identity.ino },
    realAncestor,
    rootAlias,
    rootCanonical: await fs.realpath(rootCanonical),
  };
}

it("rebases original and canonical target spellings through an ancestor alias", async () => {
  const fixture = await ancestorAliasFixture("fs-safe-mkdir-ancestor-alias-");
  const originalTarget = path.join(fixture.rootAlias, "from-alias", "nested");
  const canonicalTarget = path.join(fixture.rootCanonical, "from-canonical", "nested");

  await expect(mkdirPathComponentsWithGuards({
    rootReal: fixture.rootAlias,
    rootIdentity: fixture.identity,
    targetPath: originalTarget,
  })).resolves.toBe(path.join(fixture.rootCanonical, "from-alias", "nested"));
  await expect(mkdirPathComponentsWithGuards({
    rootReal: fixture.rootAlias,
    rootIdentity: fixture.identity,
    targetPath: canonicalTarget,
  })).resolves.toBe(canonicalTarget);

  expect((await fs.lstat(path.join(fixture.rootCanonical, "from-alias", "nested"))).isDirectory()).toBe(true);
  expect((await fs.lstat(canonicalTarget)).isDirectory()).toBe(true);
});

it("rejects a mismatched supplied alias-root identity before mutation", async () => {
  const fixture = await ancestorAliasFixture("fs-safe-mkdir-alias-identity-");
  const targetPath = path.join(fixture.rootAlias, "must-not-exist");
  const mutations: string[] = [];

  await expect(mkdirPathComponentsWithGuards({
    rootReal: fixture.rootAlias,
    rootIdentity: { dev: fixture.identity.dev, ino: fixture.identity.ino + 1n },
    targetPath,
    beforeComponent: (componentPath) => { mutations.push(componentPath); },
  })).rejects.toMatchObject({
    constructor: FsSafeError,
    code: "path-mismatch",
  });
  expect(mutations).toEqual([]);
  await expect(fs.lstat(path.join(fixture.rootCanonical, "must-not-exist"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("rejects a case-distinct sibling under an ancestor alias where supported", async (context) => {
  const container = await tempRoot("fs-safe-mkdir-alias-case-");
  const realAncestor = path.join(container, "real-ancestor");
  await fs.mkdir(realAncestor);
  if (process.platform === "win32") {
    const enabled = spawnSync(
      resolveWindowsSystemCommand("fsutil.exe"),
      ["file", "setCaseSensitiveInfo", realAncestor, "enable"],
      { stdio: "ignore", timeout: 10_000, windowsHide: true },
    );
    if (enabled.error || enabled.status !== 0) {
      context.skip();
      return;
    }
  }

  const trustedRoot = path.join(realAncestor, "Root");
  const foldedSibling = path.join(realAncestor, "root");
  try {
    await fs.mkdir(trustedRoot);
    await fs.mkdir(foldedSibling);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      context.skip();
      return;
    }
    throw error;
  }
  const trustedIdentity = await fs.lstat(trustedRoot, { bigint: true });
  const siblingIdentity = await fs.lstat(foldedSibling, { bigint: true });
  if (trustedIdentity.dev === siblingIdentity.dev && trustedIdentity.ino === siblingIdentity.ino) {
    context.skip();
    return;
  }

  const aliasAncestor = path.join(container, "ancestor-alias");
  await fs.symlink(realAncestor, aliasAncestor, process.platform === "win32" ? "junction" : "dir");
  const rootAlias = path.join(aliasAncestor, "Root");
  const targetPath = path.join(aliasAncestor, "root", "must-not-exist");
  const mutations: string[] = [];

  await expect(mkdirPathComponentsWithGuards({
    rootReal: rootAlias,
    rootIdentity: { dev: trustedIdentity.dev, ino: trustedIdentity.ino },
    targetPath,
    beforeComponent: (componentPath) => { mutations.push(componentPath); },
  })).rejects.toBeInstanceOf(FsSafeError);
  expect(mutations).toEqual([]);
  await expect(fs.lstat(path.join(foldedSibling, "must-not-exist"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

async function linkedSkills(bank: string, initial?: string) {
  const rootDir = await tempRoot("fs-safe-mkdir-symlink-");
  const realDir = path.join(rootDir, bank, "skills", "auth-doctor");
  const alias = path.join(rootDir, "skills", "auth-doctor");
  await fs.mkdir(realDir, { recursive: true });
  if (initial !== undefined) await fs.writeFile(path.join(realDir, "SKILL.md"), initial);
  await fs.mkdir(path.dirname(alias), { recursive: true });
  await fs.symlink(realDir, alias, "dir");
  return { rootDir, realDir, alias };
}

it("returns the resolved directory for an in-root symlink component", async () => {
  const { rootDir, realDir, alias } = await linkedSkills("bank");
  const targetPath = path.join(alias, "nested");
  const resolved = await mkdirPathComponentsWithGuards({ rootReal: rootDir, targetPath });
  expect(resolved).toBe(path.join(await fs.realpath(realDir), "nested"));
  expect((await fs.lstat(targetPath)).isDirectory()).toBe(true);
  expect((await fs.lstat(path.join(realDir, "nested"))).isDirectory()).toBe(true);
});

it.each([
  { name: "escape", code: "outside-workspace" },
  { name: "not-a-dir", code: "not-file" },
  { name: "bad-link", code: "not-file" },
  { name: "dangling", code: "not-file" },
])("rejects the $name component with a typed $code error", async ({ name, code }) => {
  const rootReal = await tempRoot("fs-safe-mkdir-component-");
  const component = path.join(rootReal, "skills", name);
  await fs.mkdir(path.dirname(component), { recursive: true });
  if (name === "escape") {
    await fs.symlink(await tempRoot("fs-safe-mkdir-outside-"), component, "dir");
  } else if (name === "not-a-dir") {
    await fs.writeFile(component, "content");
  } else if (name === "bad-link") {
    const file = path.join(rootReal, "target-file");
    await fs.writeFile(file, "content");
    await fs.symlink(file, component, "file");
  } else {
    await fs.symlink(path.join(rootReal, "does-not-exist"), component, "dir");
  }
  const targetPath = path.join(component, "nested");
  await expect(mkdirPathComponentsWithGuards({ rootReal, targetPath }))
    .rejects.toMatchObject({ constructor: FsSafeError, code });
});

itPosix("rechecks the resolved symlink parent on fallback writes with mkdir enabled", async () => {
  configureFsSafeNative({ mode: "off" });
  const { rootDir, realDir } = await linkedSkills("skills-bank", "# old content\n");
  const scoped = await root(rootDir);
  await expect(scoped.write("skills/auth-doctor/SKILL.md", "# new content\n", {
    encoding: "utf8", mkdir: true, overwrite: true,
  })).resolves.toBeUndefined();
  expect(await fs.readFile(path.join(realDir, "SKILL.md"), "utf8")).toBe("# new content\n");
});

itPosix("appends and opens writable files through an in-root symlinked parent", async () => {
  const rootDir = await tempRoot("fs-safe-root-writable-symlink-");
  const realDir = path.join(rootDir, "real-parent");
  await fs.mkdir(realDir);
  await fs.symlink(realDir, path.join(rootDir, "alias"), "dir");
  const r = await root(rootDir);

  await r.append("alias/logs/app.log", "entry\n");
  const opened = await r.openWritable("alias/output/result.txt");
  try {
    await opened.handle.writeFile("result\n");
  } finally {
    await opened.handle.close();
  }

  await expect(fs.readFile(path.join(realDir, "logs/app.log"), "utf8")).resolves.toBe(
    "entry\n",
  );
  await expect(fs.readFile(path.join(realDir, "output/result.txt"), "utf8")).resolves.toBe(
    "result\n",
  );
});
