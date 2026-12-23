import type { BigIntStats } from "node:fs";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { realpathSync } from "../src/realpath.js";
import { root } from "../src/root.js";
import { RemovalPathReceipts } from "../src/root-remove-receipt.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
beforeEach(() => configureFsSafeNative({ mode: "off" }));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  vi.restoreAllMocks();
  __setFsSafeTestHooksForTest();
  __resetFsSafeNativeConfigForTest();
  Object.defineProperty(process, "platform", platform);
});

async function nestedTarget(prefix: string) {
  const directory = await tempRoot(prefix);
  const ancestor = path.join(directory, "ancestor");
  const parent = path.join(ancestor, "parent");
  const target = path.join(parent, "target");
  await fs.mkdir(parent, { recursive: true });
  await fs.writeFile(target, "value");
  return { directory, ancestor, parent, target };
}

it("completes a direct-child receipt without any directory-map observations", () => {
  const rootPath = path.resolve("receipt-root");
  const rootStat = { dev: 1n, ino: 2n } as BigIntStats;
  const receipts = new RemovalPathReceipts();
  receipts.observeRoot(rootStat);

  expect(receipts.complete(rootPath, path.join(rootPath, "target"))).toEqual({
    rootStat,
    parent: undefined,
    directories: [],
  });
});

it("returns captured receipt paths in order and retains the first exact observation", () => {
  const rootPath = path.resolve("receipt-root");
  const ancestor = path.join(rootPath, "ancestor");
  const parent = path.join(ancestor, "parent");
  const rootStat = { dev: 1n, ino: 2n } as BigIntStats;
  const ancestorStat = { dev: 3n, ino: 4n } as BigIntStats;
  const ignoredReplacement = { dev: 5n, ino: 6n } as BigIntStats;
  const parentStat = { dev: 7n, ino: 8n } as BigIntStats;
  const receipts = new RemovalPathReceipts();
  receipts.observeRoot(rootStat);
  receipts.observeDirectory(ancestor, ancestorStat);
  receipts.observeDirectory(ancestor, ignoredReplacement);
  receipts.observeDirectory(parent, parentStat);

  const completed = receipts.complete(rootPath, path.join(parent, "target"));
  expect(completed?.directories.map(directory => directory.path)).toEqual([ancestor, parent]);
  expect(completed?.directories[0]?.stat).toBe(ancestorStat);
  expect(completed?.parent).toEqual({ path: parent, stat: parentStat });
});

it.each([0, 2, 8].flatMap(depth => ["file", "directory"].map(kind => ({ depth, kind }))))(
  "shares resolution observations with both $kind removal fences at depth $depth",
  async ({ depth, kind }) => {
    const directory = await tempRoot("fs-safe-remove-receipt-budget-");
    configureFsSafeNative({ mode: "off" });
    const scoped = await root(directory);
    const boundaries = [scoped.rootReal];
    for (let index = 0; index < depth; index++) boundaries.push(path.join(boundaries.at(-1)!, `level-${index}`));
    const parent = boundaries.at(-1)!;
    const target = path.join(parent, "target");
    await fs.mkdir(parent, { recursive: true });
    if (kind === "file") await fs.writeFile(target, "value");
    else await fs.mkdir(target);
    const observed = new Map(boundaries.map(dir => [dir, { exact: 0, numeric: 0 }]));
    const canonicalPaths: string[] = [];
    const lstat = fsSync.lstatSync.bind(fsSync);
    const canonicalize = realpathSync.native;
    vi.spyOn(fsSync, "lstatSync").mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
      const stat = lstat(...args);
      const count = observed.get(String(args[0]));
      if (count) {
        count[(args[1] as { bigint?: boolean } | undefined)?.bigint ? "exact" : "numeric"]++;
      }
      return stat;
    }) as typeof fsSync.lstatSync);
    const asyncLstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      const stat = await asyncLstat(...args);
      const count = observed.get(String(args[0]));
      if (count) count[args[1]?.bigint ? "exact" : "numeric"]++;
      return stat;
    });
    vi.spyOn(realpathSync, "native").mockImplementation(candidate => {
      if (observed.has(String(candidate))) canonicalPaths.push(String(candidate));
      return canonicalize(candidate);
    });

    await scoped.remove(path.relative(scoped.rootReal, target));

    expect(canonicalPaths).toEqual([parent, parent, parent]);
    for (const count of observed.values()) {
      // The exact admission observation remains unchanged. Each later fence
      // is numeric when the admitted IDs project safely; unsafe host IDs stay
      // exact. Unknown Windows observations have one bounded retry per fence.
      expect([0, 2]).toContain(count.numeric);
      expect(count.exact).toBeGreaterThanOrEqual(count.numeric === 2 ? 1 : 3);
      expect(count.exact).toBeLessThanOrEqual(count.numeric === 2 ? 4 : 6);
    }
  },
);

it.each(["before", "after"] as const)("retains an intermediate identity %s dispatch even when the parent is unchanged", async phase => {
  const { directory, ancestor, parent, target } = await nestedTarget("fs-safe-remove-receipt-intermediate-");
  const scoped = await root(directory);
  const saved = path.join(directory, "saved");
  const firstInode = 9007199254740992n;
  expect(Number(firstInode)).toBe(Number(firstInode + 1n));
  let changed = false;
  const lstat = fsSync.lstatSync.bind(fsSync);
  vi.spyOn(fsSync, "lstatSync").mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
    const stat = lstat(...args);
    if (String(args[0]) !== ancestor) return stat;
    const ino = changed ? firstInode + 1n : firstInode;
    return Object.assign(Object.create(stat), { ino: typeof stat.ino === "bigint" ? ino : Number(ino) });
  }) as typeof fsSync.lstatSync);
  const replaceAncestor = async () => {
    await fs.rename(ancestor, saved);
    await fs.mkdir(ancestor);
    await fs.rename(path.join(saved, "parent"), parent);
    changed = true;
  };
  const unlink = fs.unlink.bind(fs);
  const dispatch = vi.spyOn(fs, "unlink").mockImplementation(async candidate => {
    await unlink(candidate);
    if (phase === "after") await replaceAncestor();
  });
  if (phase === "before") __setFsSafeTestHooksForTest({ beforeRootFallbackMutation: replaceAncestor });

  await expect(scoped.remove("ancestor/parent/target", { force: true })).rejects.toMatchObject({ code: "path-mismatch" });
  expect(changed).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
  if (phase === "before") expect(await fs.readFile(target, "utf8")).toBe("value");
  else await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["before", "after"].flatMap(phase => [false, true].map(nested => ({ phase, nested }))))(
  "reports Root loss $phase dispatch (nested=$nested)", async ({ phase, nested }) => {
    const base = await tempRoot("fs-safe-remove-receipt-root-");
    const directory = path.join(base, "root");
    const relative = nested ? "ancestor/parent/target" : "target";
    const target = path.join(directory, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "value");
    const scoped = await root(directory);
    const loseRoot = async () => { await fs.rename(directory, path.join(base, "saved")); };
    if (phase === "before") __setFsSafeTestHooksForTest({ beforeRootFallbackMutation: loseRoot });
    else {
      const unlink = fs.unlink.bind(fs);
      vi.spyOn(fs, "unlink").mockImplementationOnce(async candidate => { await unlink(candidate); await loseRoot(); });
    }
    await expect(scoped.remove(relative, { force: true })).rejects.toMatchObject({
      code: phase === "after" && !nested ? "not-found" : "path-mismatch",
    });
  },
);

it("preserves deny-policy precedence over the later admission identity fences", async () => {
  const directory = await tempRoot("fs-safe-remove-receipt-denial-order-");
  const parent = path.join(directory, "parent");
  const target = path.join(parent, "target");
  await fs.mkdir(parent);
  await fs.writeFile(target, "value");
  const scoped = await root(directory);
  const lstat = fsSync.lstatSync.bind(fsSync);
  let exactParentObservations = 0;
  vi.spyOn(fsSync, "lstatSync").mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
    const stat = lstat(...args);
    const options = args[1] as { bigint?: boolean } | undefined;
    if (String(args[0]) === parent && options?.bigint === true && ++exactParentObservations > 1) {
      return Object.assign(Object.create(stat), { ino: BigInt(stat.ino) + 1n });
    }
    return stat;
  }) as typeof fsSync.lstatSync);

  await expect(scoped.remove("parent/target", {
    denyMutations: { paths: [target] },
  })).rejects.toMatchObject({ code: "denied-path" });

  expect(exactParentObservations).toBe(1);
  expect(await fs.readFile(target, "utf8")).toBe("value");
});

it.each([undefined, "follow-parents-within-root"] as const)(
  "recaptures an unvisited canonical ancestor after an allowed parent alias (%s)", async mutationSymlinks => {
    const { directory, ancestor, target } = await nestedTarget("fs-safe-remove-receipt-alias-");
    await fs.symlink(ancestor, path.join(directory, "alias"), process.platform === "win32" ? "junction" : "dir");
    configureFsSafeNative({ mode: "off" });
    const scoped = await root(directory);
    const canonicalize = realpathSync.native;
    const rootCanonicalizations: string[] = [];
    vi.spyOn(realpathSync, "native").mockImplementation(candidate => {
      if (String(candidate) === scoped.rootReal) rootCanonicalizations.push(String(candidate));
      return canonicalize(candidate);
    });

    await expect(scoped.remove("alias/parent/target", { mutationSymlinks: "reject" })).rejects.toMatchObject({ code: "symlink" });
    await scoped.remove("alias/parent/target", { mutationSymlinks });

    expect(rootCanonicalizations).toHaveLength(3);
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.lstat(path.join(directory, "alias"))).isSymbolicLink()).toBe(true);
  },
);

it("preserves final unlink aliases and explicit final-symlink rejection", async () => {
  const { directory, parent, target } = await nestedTarget("fs-safe-remove-receipt-leaf-alias-");
  await fs.symlink(target, path.join(parent, "symlink"), "file");
  await fs.link(target, path.join(parent, "hardlink"));
  const scoped = await root(directory);
  await expect(scoped.remove("ancestor/parent/symlink", { mutationSymlinks: "follow-parents-within-root" }))
    .rejects.toMatchObject({ code: "symlink" });
  await scoped.remove("ancestor/parent/symlink");
  await scoped.remove("ancestor/parent/hardlink");
  expect(await fs.readFile(target, "utf8")).toBe("value");
  expect(await fs.readdir(parent)).toEqual(["target"]);
});

it.each([1, 2, 3])("checks the full canonical parent route at observation %s", async failAt => {
  const { directory, parent, target } = await nestedTarget("fs-safe-remove-receipt-canonical-");
  const scoped = await root(directory);
  const canonicalize = realpathSync.native;
  let observations = 0;
  vi.spyOn(realpathSync, "native").mockImplementation(candidate => {
    if (String(candidate) === parent && ++observations === failAt) return path.join(directory, "different-parent");
    return canonicalize(candidate);
  });
  const unlink = vi.spyOn(fs, "unlink");

  await expect(scoped.remove("ancestor/parent/target", { force: true })).rejects.toMatchObject({ code: "path-mismatch" });

  expect(observations).toBe(failAt);
  expect(unlink).toHaveBeenCalledTimes(failAt === 3 ? 1 : 0);
  if (failAt < 3) expect(await fs.readFile(target, "utf8")).toBe("value");
});

it.each(["leaf", "parent", "intermediate"].flatMap(missing => [false, true].map(force => ({ missing, force }))))(
  "preserves a missing $missing result (force=$force)", async ({ missing, force }) => {
    const directory = await tempRoot("fs-safe-remove-receipt-missing-");
    const ancestor = path.join(directory, "ancestor");
    const parent = path.join(ancestor, "parent");
    if (missing === "leaf") await fs.mkdir(parent, { recursive: true });
    if (missing === "parent") await fs.mkdir(ancestor);
    const scoped = await root(directory);
    const unlink = vi.spyOn(fs, "unlink");
    const pending = scoped.remove("ancestor/parent/target", { force });
    if (force) await pending;
    else await expect(pending).rejects.toMatchObject({ code: "not-found" });
    expect(unlink).not.toHaveBeenCalled();
  },
);

it("rejects a lost retained prefix while tolerating a missing parent", async () => {
  const directory = await tempRoot("fs-safe-remove-receipt-missing-prefix-");
  const ancestor = path.join(directory, "ancestor");
  const parent = path.join(ancestor, "missing-parent");
  await fs.mkdir(ancestor);
  const scoped = await root(directory);
  const lstat = fsSync.lstatSync.bind(fsSync);
  let parentObservations = 0;
  let moved = false;
  vi.spyOn(fsSync, "lstatSync").mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
    if (String(args[0]) === parent && ++parentObservations === 2) {
      fsSync.renameSync(ancestor, path.join(directory, "saved"));
      moved = true;
    }
    return lstat(...args);
  }) as typeof fsSync.lstatSync);

  await expect(scoped.remove("ancestor/missing-parent/target", { force: true })).rejects.toMatchObject({ code: "path-mismatch" });
  expect(moved).toBe(true);
});
