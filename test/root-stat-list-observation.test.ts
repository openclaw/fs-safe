import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  __resetFsSafeNativeConfigForTest,
  configureFsSafeNative,
} from "../src/native-config.js";
import { fileObservation } from "../src/file-observation.js";
import { realpathSync } from "../src/realpath.js";
import { resolveRootContext } from "../src/root-context.js";
import { resolvePinnedObservedPathInRoot } from "../src/root-observed-path.js";
import { root } from "../src/root.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
beforeEach(() => configureFsSafeNative({ mode: "off" }));
afterEach(() => {
  vi.restoreAllMocks();
  __setFsSafeTestHooksForTest();
  __resetFsSafeNativeConfigForTest();
});

async function directAndNestedFiles(prefix: string) {
  const rootDir = await tempRoot(prefix);
  const selected = path.join(rootDir, "selected");
  await fs.mkdir(selected);
  await fs.writeFile(path.join(rootDir, "direct"), "inside");
  await fs.writeFile(path.join(selected, "value"), "inside");
  return rootDir;
}

async function selectedFile(prefix: string, contents = "inside") {
  const rootDir = await tempRoot(prefix);
  const selected = path.join(rootDir, "selected");
  await fs.mkdir(selected);
  await fs.writeFile(path.join(selected, "value"), contents);
  return { rootDir, selected };
}

function observeMetadata() {
  const originalStat = fsSync.statSync.bind(fsSync);
  const originalLstat = fsSync.lstatSync.bind(fsSync);
  // Project safe IDs consistently; the budget does not depend on host inode width.
  const project = (stat: fsSync.Stats | fsSync.BigIntStats) => Object.assign(Object.create(stat),
    typeof stat.dev === "bigint" ? { dev: 7n, ino: 11n } : { dev: 7, ino: 11 });
  vi.spyOn(fsSync, "statSync").mockImplementation((candidate, options) =>
    project(originalStat(candidate, options as never)));
  const lstat = vi.spyOn(fsSync, "lstatSync").mockImplementation((candidate, options) =>
    project(originalLstat(candidate, options as never)));
  const originalAsyncStat = fs.stat.bind(fs);
  const originalAsyncLstat = fs.lstat.bind(fs);
  vi.spyOn(fs, "stat").mockImplementation(async (candidate, options) =>
    project(await originalAsyncStat(candidate, options as never)));
  const asyncLstat = vi.spyOn(fs, "lstat").mockImplementation(async (candidate, options) =>
    project(await originalAsyncLstat(candidate, options as never)));
  return { lstat, asyncLstat };
}

it.skipIf(process.platform === "win32")("uses ordinary metadata within unchanged descendant observation budgets", async () => {
  const rootDir = await directAndNestedFiles("fs-safe-observation-numeric-budget-");
  const { lstat, asyncLstat } = observeMetadata();
  const capability = await root(rootDir);
  const realpath = vi.spyOn(realpathSync, "native");
  const operations = [
    { run: () => capability.stat("direct"), lstats: 4, canonical: 1 },
    { run: () => capability.exists("direct"), lstats: 4, canonical: 1 },
    { run: () => capability.stat("selected/value"), lstats: 6, canonical: 2 },
    { run: () => capability.list("selected"), lstats: 4, canonical: 2 },
    { run: () => capability.list("selected", { withFileTypes: true }), lstats: 5, canonical: 2 },
  ];
  for (const operation of operations) {
    lstat.mockClear();
    asyncLstat.mockClear();
    realpath.mockClear();
    await operation.run();
    expect(lstat.mock.calls.length + asyncLstat.mock.calls.length).toBe(operation.lstats);
    expect(realpath).toHaveBeenCalledTimes(operation.canonical);
    expect([...lstat.mock.calls, ...asyncLstat.mock.calls].every(call => call.length === 1 || call[1]?.bigint === true)).toBe(true);
  }
});

it("reuses operation-owned receipt records without exposing write-only path fields", async () => {
  const rootDir = await directAndNestedFiles("fs-safe-observation-record-ownership-");
  const context = await resolveRootContext(rootDir);

  const direct = await resolvePinnedObservedPathInRoot(context, "direct", "stat");
  expect(direct?.receipt).toBeDefined();
  expect(direct).not.toHaveProperty("relativePosix");
  expect(direct?.receipt?.rootGuard.identity).toBe(context.rootIdentity);
  expect(direct?.receipt?.directoryGuard).toBe(direct?.receipt?.rootGuard);

  const nested = await resolvePinnedObservedPathInRoot(context, "selected/value", "stat");
  expect(nested?.receipt).toBeDefined();
  expect(nested?.receipt?.rootGuard.identity).toBe(context.rootIdentity);
  expect(nested?.receipt?.directoryGuard).not.toBe(nested?.receipt?.target);

  const listed = await resolvePinnedObservedPathInRoot(context, "selected", "directory");
  expect(listed?.receipt).toBeDefined();
  expect(listed?.receipt?.rootGuard.identity).toBe(context.rootIdentity);
  expect(listed?.receipt?.directoryGuard).toBe(listed?.receipt?.target);
});

it("preserves the root-only initial and final stat hooks", async () => {
  const rootDir = await tempRoot("fs-safe-root-only-observation-");
  await fs.writeFile(path.join(rootDir, "value"), "inside");
  const capability = await root(rootDir);
  const context = await resolveRootContext(rootDir);
  expect((await resolvePinnedObservedPathInRoot(context, ".", "stat"))?.receipt).toBeDefined();
  expect((await resolvePinnedObservedPathInRoot(context, ".", "directory"))?.receipt).toBeDefined();
  const events: string[] = [];
  __setFsSafeTestHooksForTest({
    beforeRootStatInitialObservation: () => { events.push("initial"); },
    beforeRootStatObservation: () => { events.push("final"); },
    beforeRootListObservation: () => { events.push("list"); },
  });
  await expect(capability.stat(".")).resolves.toMatchObject({ isDirectory: true });
  expect(events).toEqual(["initial", "final"]);
  events.length = 0;
  await expect(capability.list(".")).resolves.toEqual(["value"]);
  expect(events).toEqual(["list"]);
});

it.each(["selected/./value", "selected//value", "selected////value"])(
  "keeps unusual spelling %s on the general observation path", async spelling => {
    const { rootDir } = await selectedFile("fs-safe-observation-spelling-");
    const capability = await root(rootDir);
    const context = await resolveRootContext(rootDir);
    expect((await resolvePinnedObservedPathInRoot(context, spelling, "stat"))?.receipt).toBeUndefined();
    await expect(capability.stat(spelling)).resolves.toMatchObject({ isFile: true });
    await expect(capability.stat(spelling.replace("value", "missing")))
      .rejects.toMatchObject({ code: "not-found" });
  },
);

it("rejects parent traversal before the general observation path", async () => {
  const { rootDir } = await selectedFile("fs-safe-observation-parent-traversal-");
  const capability = await root(rootDir);
  const context = await resolveRootContext(rootDir);
  const spelling = "selected/../selected/value";
  expect((await resolvePinnedObservedPathInRoot(context, spelling, "stat"))?.receipt).toBeUndefined();
  const lstat = vi.spyOn(fsSync, "lstatSync");
  await expect(capability.stat(spelling)).rejects.toMatchObject({ code: "invalid-path" });
  expect(lstat).not.toHaveBeenCalled();
});

it("retains the general path for an admitted directory alias", async () => {
  const { rootDir, selected } = await selectedFile("fs-safe-observation-alias-");
  await fs.symlink(selected, path.join(rootDir, "alias"), process.platform === "win32" ? "junction" : "dir");
  const capability = await root(rootDir);
  const context = await resolveRootContext(rootDir);
  expect((await resolvePinnedObservedPathInRoot(context, "alias/value", "stat"))?.receipt).toBeUndefined();
  expect((await resolvePinnedObservedPathInRoot(context, "alias/", "directory"))?.receipt).toBeUndefined();
  await expect(capability.stat("alias/value")).resolves.toMatchObject({ isFile: true });
  await expect(capability.list("alias/")).resolves.toEqual(["value"]);
});

it("keeps root failure ahead of the selected directory's list error", async () => {
  const rootDir = await tempRoot("fs-safe-observation-error-order-");
  const selected = path.join(rootDir, "selected");
  await fs.mkdir(selected);
  const capability = await root(rootDir);
  const originalLstat = fsSync.lstatSync.bind(fsSync);
  const rootFailure = Object.assign(new Error("root observation denied"), { code: "EACCES" });
  const listFailure = Object.assign(new Error("list observation missing"), { code: "ENOENT" });
  __setFsSafeTestHooksForTest({
    beforeRootListObservation: () => {
      vi.spyOn(fsSync, "lstatSync").mockImplementation((candidate, options) => {
        if (path.resolve(String(candidate)) === rootDir) throw rootFailure;
        return originalLstat(candidate, options as never);
      });
      throw listFailure;
    },
  });
  await expect(capability.list("selected")).rejects.toMatchObject({ code: "path-mismatch", cause: rootFailure });
});

it.each([false, true])("keeps root failure ahead of the final parent fence after collecting stat metadata (fallback=%s)", async fallback => {
  const { rootDir, selected: parent } = await selectedFile("fs-safe-stat-final-fence-order-", "unchanged metadata source");
  const relative = "selected/value";
  const target = path.join(parent, "value");
  const capability = await root(rootDir);
  const before = await fs.stat(target, { bigint: true });
  const rootFailure = Object.assign(new Error("root fence denied"), { code: "EACCES" });
  const parentFailure = Object.assign(new Error("parent fence denied"), { code: "EIO" });
  const lstat = fsSync.lstatSync.bind(fsSync);
  const asyncLstat = fs.lstat.bind(fs);
  const events: string[] = [];
  let initialCalls = 0, observationCalls = 0;
  __setFsSafeTestHooksForTest({
    ...(fallback ? { beforeRootStatInitialObservation: () => { initialCalls += 1; } } : {}),
    beforeRootStatObservation(candidate) {
      expect(candidate).toBe(target);
      observationCalls += 1;
      // Arm both failures only after admission; the final leaf sample stays real.
      const observe = (file: fsSync.PathLike) => {
        const pathname = path.resolve(String(file));
        if (pathname === capability.rootReal) {
          events.push("root-fence");
          throw rootFailure;
        }
        if (pathname === parent) {
          events.push("parent-fence");
          throw parentFailure;
        }
        if (pathname === target) events.push("leaf-sample");
      };
      vi.spyOn(fsSync, "lstatSync").mockImplementation((file, options) => {
        observe(file);
        return lstat(file, options as never);
      });
      vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
        observe(file);
        return asyncLstat(file, options as never);
      });
    },
  });
  const observation = fileObservation();
  try {
    const caught = await observation.run(() => capability.stat(relative)).then(
      () => ({ rejected: false as const }),
      (error: unknown) => ({ rejected: true as const, error }),
    );
    expect(caught.rejected).toBe(true);
    if (!caught.rejected) throw new Error("metadata escaped a failed final root fence");
    expect(caught.error).toMatchObject({ code: "path-mismatch", cause: rootFailure });
    expect((caught.error as Error).cause === rootFailure).toBe(true);
    expect(initialCalls).toBe(fallback ? 1 : 0);
    expect(observationCalls).toBe(1);
    expect(events[0]).toBe("leaf-sample");
    expect(events.at(-1)).toBe("root-fence");
    expect(events.filter(event => event === "root-fence")).toHaveLength(1);
    expect(events).not.toContain("parent-fence");
    expect(observation.has(caught.error, `stat-leaf-missing:${target}`)).toBe(false);
    expect(observation.has(caught.error, `stat-leaf-changed:${target}`)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    __setFsSafeTestHooksForTest();
  }
  const after = await fs.stat(target, { bigint: true });
  expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: before.dev, ino: before.ino });
  expect(await fs.readFile(target, "utf8")).toBe("unchanged metadata source");
});

async function containmentTree(prefix: string, child = "") {
  const container = await tempRoot(prefix);
  const rootDir = path.join(container, "root");
  const selected = path.join(rootDir, "selected");
  const target = path.join(selected, child);
  const outside = path.join(container, "outside");
  await fs.mkdir(target, { recursive: true });
  await fs.mkdir(outside);
  return { rootDir, selected, target, outside };
}

async function replaceDirectoryWithAlias(directory: string, replacement: string): Promise<void> {
  await fs.rename(directory, `${directory}-original`);
  await fs.symlink(replacement, directory, process.platform === "win32" ? "junction" : "dir");
}

it("rejects stat metadata when a selected parent is redirected before observation", async () => {
  const { rootDir, selected, outside } = await containmentTree("fs-safe-stat-parent-containment-");
  await fs.writeFile(path.join(selected, "value"), "inside");
  await fs.writeFile(path.join(outside, "value"), "outside metadata must not be returned");
  const capability = await root(rootDir);
  let intercepted = false;
  __setFsSafeTestHooksForTest({
    async beforeRootStatObservation(targetPath) {
      expect(targetPath).toBe(path.join(selected, "value"));
      intercepted = true;
      await replaceDirectoryWithAlias(selected, outside);
    },
  });

  await expect(capability.stat("selected/value")).rejects.toMatchObject({ code: "path-mismatch" });
  expect(intercepted).toBe(true);
  await expect(fs.readFile(path.join(outside, "value"), "utf8"))
    .resolves.toBe("outside metadata must not be returned");
});

it("rejects stat metadata when the exact selected target becomes an outside alias", async () => {
  const { rootDir, target, outside } = await containmentTree("fs-safe-stat-target-containment-", "target");
  await fs.writeFile(path.join(outside, "secret"), "outside");
  const capability = await root(rootDir);
  __setFsSafeTestHooksForTest({
    async beforeRootStatObservation(targetPath) {
      expect(targetPath).toBe(target);
      await replaceDirectoryWithAlias(target, outside);
    },
  });

  await expect(capability.stat("selected/target")).rejects.toMatchObject({ code: "path-mismatch" });
});

it("checks the admitted parent before exposing an initial not-found observation", async () => {
  const { rootDir, selected, outside } = await containmentTree("fs-safe-stat-initial-error-containment-");
  const original = `${selected}-original`;
  const capability = await root(rootDir);
  __setFsSafeTestHooksForTest({
    async beforeRootStatInitialObservation(targetPath) {
      expect(targetPath).toBe(path.join(selected, "missing"));
      await replaceDirectoryWithAlias(selected, outside);
    },
  });

  try {
    await expect(capability.stat("selected/missing")).rejects.toMatchObject({ code: "path-mismatch" });
  } finally {
    __setFsSafeTestHooksForTest();
    await fs.unlink(selected);
    await fs.rename(original, selected);
  }
  await expect(capability.stat("selected/missing")).rejects.toMatchObject({ code: "not-found" });
  await expect(capability.exists("selected/missing")).resolves.toBe(false);
});

it.each([false, true])(
  "preserves not-found when list selects an existing regular file (withFileTypes=%s)",
  async (withFileTypes) => {
    const rootDir = await tempRoot("fs-safe-list-file-compatibility-");
    await fs.writeFile(path.join(rootDir, "value"), "not a directory");
    const capability = await root(rootDir);

    const listing = withFileTypes
      ? capability.list("value", { withFileTypes: true })
      : capability.list("value");
    await expect(listing).rejects.toMatchObject({ code: "not-found" });
  },
);

it.skipIf(process.platform === "win32")(
  "reuses exact traversal receipts without redundant metadata or canonicalization calls",
  async () => {
    const rootDir = await directAndNestedFiles("fs-safe-stat-list-fused-receipt-");
    const { lstat, asyncLstat } = observeMetadata();
    const capability = await root(rootDir);
    const realpath = vi.spyOn(realpathSync, "native");
    await expect(capability.stat("direct")).resolves.toMatchObject({ isFile: true });
    expect(lstat.mock.calls.length + asyncLstat.mock.calls.length).toBe(4);
    expect(realpath).toHaveBeenCalledTimes(1);

    lstat.mockClear();
    asyncLstat.mockClear();
    realpath.mockClear();
    await expect(capability.stat("selected/value")).resolves.toMatchObject({ isFile: true });
    expect(lstat.mock.calls.length + asyncLstat.mock.calls.length).toBe(6);
    expect(realpath).toHaveBeenCalledTimes(2);

    lstat.mockClear();
    asyncLstat.mockClear();
    realpath.mockClear();
    await expect(capability.list("selected", { withFileTypes: true })).resolves.toEqual([
      expect.objectContaining({ name: "value", isFile: true }),
    ]);
    expect(lstat.mock.calls.length + asyncLstat.mock.calls.length).toBe(5);
    expect(realpath).toHaveBeenCalledTimes(2);
  },
);

it.each(["ENOENT", "ENOTDIR"])(
  "normalizes %s from traversal receipt canonicalization",
  async (code) => {
    const { rootDir, selected } = await selectedFile("fs-safe-observation-canonical-error-");
    const capability = await root(rootDir);
    const native = realpathSync.native.bind(realpathSync);
    const failure = Object.assign(new Error("canonicalization unavailable"), { code });
    vi.spyOn(realpathSync, "native").mockImplementation((candidate) => {
      if (path.resolve(String(candidate)) === selected) throw failure;
      return native(candidate);
    });
    await expect(capability.stat("selected/value")).rejects.toMatchObject({ code: "not-found" });
    await expect(capability.exists("selected/value")).resolves.toBe(false);
    await expect(capability.list("selected")).rejects.toMatchObject({ code: "not-found" });
  },
);

it.skipIf(process.platform !== "win32")(
  "handles a persistent unknown identity as an ordinary non-directory observation",
  async () => {
    const rootDir = await tempRoot("fs-safe-list-file-zero-identity-");
    const filePath = path.join(rootDir, "value");
    await fs.writeFile(filePath, "inside");
    const capability = await root(rootDir);
    const originalLstat = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((candidate, options) => {
      const stat = originalLstat(candidate, options as never);
      return path.resolve(String(candidate)) === filePath && typeof stat.dev === "bigint"
        ? Object.assign(Object.create(stat), { dev: 0n, ino: 0n })
        : stat;
    });
    await expect(capability.list("value")).rejects.toMatchObject({ code: "not-found" });
    await expect(capability.list("value", { withFileTypes: true }))
      .rejects.toMatchObject({ code: "not-found" });
    await expect(capability.stat("value/child")).rejects.toMatchObject({ code: "path-alias" });
  },
);

it.each([false, true])(
  "rejects a redirected selected directory before returning list metadata (withFileTypes=%s)",
  async (withFileTypes) => {
    const { rootDir, selected, outside } = await containmentTree("fs-safe-list-containment-");
    await fs.writeFile(path.join(selected, "inside"), "inside");
    await fs.writeFile(path.join(outside, "outside-secret"), "outside metadata must not be returned");
    const capability = await root(rootDir);
    let interceptedMode: boolean | undefined;
    __setFsSafeTestHooksForTest({
      async beforeRootListObservation(directoryPath, observedWithFileTypes) {
        expect(directoryPath).toBe(selected);
        interceptedMode = observedWithFileTypes;
        await replaceDirectoryWithAlias(selected, outside);
      },
    });

    const listing = withFileTypes
      ? capability.list("selected", { withFileTypes: true })
      : capability.list("selected");
    await expect(listing).rejects.toMatchObject({ code: "path-mismatch" });
    expect(interceptedMode).toBe(withFileTypes);
    await expect(fs.readdir(outside)).resolves.toEqual(["outside-secret"]);
  },
);
