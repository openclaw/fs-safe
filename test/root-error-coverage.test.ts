import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectFsSafeError } from "./helpers/security.js";
import { itPosix, useTempDirs, useRealTempDirs } from "./helpers/vitest.js";
import { FsSafeError } from "../src/errors.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { openLocalFileSafely, root as openRoot, type Root } from "../src/root.js";
import { resolvePathInRoot, resolveRootContext } from "../src/root-context.js";
import { resolveStrictExistingPathsWithinRoot } from "../src/root-paths.js";
import * as realpathOwner from "../src/realpath.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";

const { tempRoot: rawTempRoot } = useTempDirs();
const { tempRoot } = useRealTempDirs();

afterEach(() => {
  __setFsSafeTestHooksForTest(undefined);
  vi.restoreAllMocks();
});

describe("Root open error paths", () => {
  it.each(["ENOENT", "ENOTDIR"])("preserves the original %s in a local open failure", async code => {
    const filePath = path.join(await rawTempRoot("fs-safe-local-open-"), "value");
    const missing = Object.assign(new Error("open failed"), { code });
    vi.spyOn(fs, "open").mockRejectedValueOnce(missing);
    const failure = await openLocalFileSafely({ filePath }).catch((error: Error) => error);
    expect(failure).toMatchObject({ code: "not-found", category: "operational", message: "file not found" });
    expect((failure as Error).cause).toBe(missing);
  });

  it("preserves the local lookup failure after opening and closes the handle", async () => {
    const filePath = path.join(await rawTempRoot("fs-safe-local-lookup-"), "value");
    await fs.writeFile(filePath, "value");
    const missing = Object.assign(new Error("lookup failed"), { code: "ENOENT" });
    let opened: fs.FileHandle | undefined;
    __setFsSafeTestHooksForTest({
      afterOpen(_, handle) {
        opened = handle;
        vi.spyOn(fsSync, "lstatSync").mockImplementationOnce(() => { throw missing; });
      },
    });
    const failure = await openLocalFileSafely({ filePath }).catch((error: Error) => error);
    expect(failure).toMatchObject({ code: "not-found", message: "file not found" });
    expect((failure as Error).cause).toBe(missing);
    expect(opened?.fd).toBe(-1);
  });

  itPosix("rejects direct local symlinks before open", async () => {
    const rootDir = await tempRoot("fs-safe-local-symlink-");
    const target = path.join(rootDir, "target.txt");
    const link = path.join(rootDir, "link.txt");
    await fs.writeFile(target, "target");
    await fs.symlink(target, link);

    await expectFsSafeError(openLocalFileSafely({ filePath: link }), "symlink");
  });

  itPosix("maps a final symlink introduced immediately before open", async () => {
    const rootDir = await tempRoot("fs-safe-open-symlink-race-");
    const filePath = path.join(rootDir, "value.txt");
    const displacedPath = path.join(rootDir, "value-original.txt");
    await fs.writeFile(filePath, "trusted");
    const scoped = await openRoot(rootDir);
    __setFsSafeTestHooksForTest({
      async beforeOpen(openedPath) {
        if (openedPath !== filePath) return;
        await fs.rename(filePath, displacedPath);
        await fs.symlink(displacedPath, filePath);
      },
    });

    await expectFsSafeError(scoped.open("value.txt"), "symlink");
    await expect(fs.readFile(displacedPath, "utf8")).resolves.toBe("trusted");
  });

  itPosix("detects followed and rejected symlink swaps after open", async () => {
    const rootDir = await tempRoot("fs-safe-open-post-swap-");
    const first = path.join(rootDir, "first.txt");
    const second = path.join(rootDir, "second.txt");
    const link = path.join(rootDir, "link.txt");
    await fs.writeFile(first, "first");
    await fs.writeFile(second, "second");
    await fs.symlink(first, link);
    const scoped = await openRoot(rootDir);
    __setFsSafeTestHooksForTest({
      async afterOpen(openedPath) {
        if (openedPath !== link) return;
        await fs.rm(link);
        await fs.symlink(second, link);
      },
    });
    await expectFsSafeError(
      scoped.open("link.txt", { symlinks: "follow-within-root" }),
      "path-mismatch",
    );

    const regular = path.join(rootDir, "regular.txt");
    const displaced = path.join(rootDir, "regular-original.txt");
    await fs.writeFile(regular, "regular");
    __setFsSafeTestHooksForTest({
      async afterOpen(openedPath) {
        if (openedPath !== regular) return;
        await fs.rename(regular, displaced);
        await fs.symlink(displaced, regular);
      },
    });
    await expectFsSafeError(scoped.open("regular.txt"), "symlink");
    await expect(fs.readFile(displaced, "utf8")).resolves.toBe("regular");
  });

  it("normalizes a file removed after open and closes on hook failure", async () => {
    const rootDir = await tempRoot("fs-safe-open-vanished-");
    const vanished = path.join(rootDir, "vanished.txt");
    await fs.writeFile(vanished, "value");
    const scoped = await openRoot(rootDir);
    __setFsSafeTestHooksForTest({
      async afterOpen(openedPath) {
        if (openedPath === vanished) await fs.rm(vanished);
      },
    });
    await expect(scoped.open("vanished.txt")).rejects.toMatchObject({
      code: "not-found", message: "file not found", cause: expect.objectContaining({ code: "ENOENT" }),
    });

    const failed = path.join(rootDir, "failed.txt");
    await fs.writeFile(failed, "value");
    const sentinel = new Error("after-open failure");
    __setFsSafeTestHooksForTest({
      afterOpen() { throw sentinel; },
    });
    await expect(openLocalFileSafely({ filePath: failed })).rejects.toBe(sentinel);
  });

  it("does not let descriptor-close failures replace successful reads or disposal", async () => {
    const rootDir = await tempRoot("fs-safe-close-failure-");
    const first = path.join(rootDir, "first.txt");
    const second = path.join(rootDir, "second.txt");
    const third = path.join(rootDir, "third.txt");
    for (const [file, content] of [[first, "first"], [second, "second"], [third, "third"]] as const) {
      await fs.writeFile(file, content);
    }
    const cleanups: Array<() => Promise<void>> = [];
    const failClose = (handle: Awaited<ReturnType<typeof fs.open>>) => {
      cleanups.push(handle.close.bind(handle));
      Object.defineProperty(handle, "close", {
        configurable: true,
        value: async () => {
          throw new Error("injected close failure");
        },
      });
    };

    const opened = await openLocalFileSafely({ filePath: first });
    failClose(opened.handle);
    await expect(opened[Symbol.asyncDispose]()).resolves.toBeUndefined();

    const scoped = await openRoot(rootDir);
    __setFsSafeTestHooksForTest({
      afterOpen(openedPath, handle) {
        if (openedPath === second || openedPath === third) failClose(handle);
      },
    });
    await expect(scoped.readText("second.txt")).resolves.toBe("second");
    await expect(resolveStrictExistingPathsWithinRoot({
      rootDir,
      requestedPaths: ["third.txt"],
      scopeLabel: "test root",
    })).resolves.toMatchObject({ ok: true });

    await Promise.all(cleanups.map(async (cleanup) => await cleanup()));
  });
});

describe("Root writable error paths", () => {
  itPosix("rejects a hardlink or symlink introduced only after the writable open", async () => {
    const rootDir = await tempRoot("fs-safe-writable-open-race-");
    const hardlinkTarget = path.join(rootDir, "hardlink-target.txt");
    const hardlinkAlias = path.join(rootDir, "hardlink-alias.txt");
    const symlinkTarget = path.join(rootDir, "symlink-target.txt");
    const symlinkOriginal = path.join(rootDir, "symlink-original.txt");
    const outside = await tempRoot("fs-safe-writable-open-outside-");
    const outsideFile = path.join(outside, "outside.txt");
    await fs.writeFile(hardlinkTarget, "hardlink");
    await fs.writeFile(symlinkTarget, "inside");
    await fs.writeFile(outsideFile, "outside");
    const scoped = await openRoot(rootDir);
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (candidate, flags, mode) => {
      const handle = await realOpen(candidate, flags, mode);
      if (String(candidate) === hardlinkTarget) {
        await fs.link(hardlinkTarget, hardlinkAlias);
      } else if (String(candidate) === symlinkTarget) {
        await fs.rename(symlinkTarget, symlinkOriginal);
        await fs.symlink(outsideFile, symlinkTarget);
      }
      return handle;
    });

    await expectFsSafeError(scoped.openWritable("hardlink-target.txt"), "hardlink");
    await expectFsSafeError(scoped.openWritable("symlink-target.txt"), "symlink");
    await expect(fs.readFile(outsideFile, "utf8")).resolves.toBe("outside");
    await expect(fs.readFile(symlinkOriginal, "utf8")).resolves.toBe("inside");
  });

  it("maps a no-follow writable open failure and preserves unknown open errors", async () => {
    const rootDir = await tempRoot("fs-safe-writable-open-errors-");
    const symlinkRace = path.join(rootDir, "symlink-race.txt");
    const denied = path.join(rootDir, "denied.txt");
    await fs.writeFile(symlinkRace, "value");
    await fs.writeFile(denied, "value");
    const scoped = await openRoot(rootDir);
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (candidate, flags, mode) => {
      if (String(candidate) === symlinkRace) {
        throw Object.assign(new Error("symlink loop"), { code: "ELOOP" });
      }
      if (String(candidate) === denied) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return await realOpen(candidate, flags, mode);
    });

    await expectFsSafeError(scoped.openWritable("symlink-race.txt"), "symlink");
    await expect(scoped.openWritable("denied.txt")).rejects.toMatchObject({ code: "EACCES" });
  });
});

describe("root context error paths", () => {
  it("resolves through the retained context and preserves an unexpected root lookup errno", async () => {
    const rootDir = await tempRoot("fs-safe-root-context-");
    await expect(resolvePathInRoot(await resolveRootContext(rootDir), "value.txt"))
      .resolves.toMatchObject({ resolved: path.join(rootDir, "value.txt") });

    const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
    if (process.platform === "win32") vi.spyOn(realpathOwner.realpathSync, "native").mockImplementationOnce(() => { throw denied; });
    else vi.spyOn(realpathOwner, "realpathNative").mockRejectedValueOnce(denied);
    await expect(resolveRootContext(rootDir)).rejects.toBe(denied);
  });
});

class CustomFailure extends Error { readonly code = "EACCES"; }
const cases = [
  { name: "Error", value: Object.assign(new Error("not public diagnostic text"), { code: "EIO" }), writeCode: "invalid-path" },
  { name: "Error subclass", value: new CustomFailure("not public diagnostic text"), writeCode: "invalid-path" },
  { name: "cross-realm Error", value: vm.runInNewContext('Object.assign(new Error("foreign"), { code: "EIO" })') as unknown, writeCode: "invalid-path" },
  { name: "errno record", value: { code: "EIO" }, writeCode: "invalid-path" },
  { name: "undefined", value: undefined, writeCode: "invalid-path" },
  { name: "null", value: null, writeCode: "invalid-path" },
  { name: "false", value: false, writeCode: "invalid-path" },
  { name: "zero", value: 0, writeCode: "invalid-path" },
  { name: "bigint", value: 0n, writeCode: "invalid-path" },
  { name: "symbol", value: Symbol("failure"), writeCode: "invalid-path" },
  { name: "collision string", value: "EEXIST", writeCode: "already-exists" },
] as const;

const routes = [
  {
    name: "stream create without details",
    ownDetailsOption: false,
    run: (scoped: Root) => scoped.create("nested/value", (async function* () { yield Buffer.from("value"); })()),
  },
  { name: "mkdir with explicit undefined details", ownDetailsOption: true, run: (scoped: Root) => scoped.mkdir("created") },
];

async function fixture(value: unknown) {
  configureFsSafeNative({ mode: "off" });
  const directory = await tempRoot("fs-safe-error-cause-");
  await fs.mkdir(path.join(directory, "nested"));
  const scoped = await openRoot(directory);
  __setFsSafeTestHooksForTest({ beforeRootFallbackMutation: () => { throw value; } });
  return { directory, scoped };
}

async function captureWithInheritedDetails(run: () => Promise<unknown>, cause: unknown) {
  const original = Object.getOwnPropertyDescriptor(Object.prototype, "details");
  const inherited = Object.freeze({ marker: "inherited error details" });
  let optionReads = 0;
  Object.defineProperty(Object.prototype, "details", {
    configurable: true,
    get(this: object) {
      if (Object.getPrototypeOf(this) === Object.prototype &&
          Object.getOwnPropertyDescriptor(this, "cause")?.value === cause && Object.hasOwn(this, "cause")) {
        optionReads++;
      }
      return inherited;
    },
  });
  try {
    try { await run(); } catch (error) { return { error, inherited, optionReads }; }
    throw new Error("Expected public operation to fail");
  } finally {
    if (original) Object.defineProperty(Object.prototype, "details", original);
    else Reflect.deleteProperty(Object.prototype, "details");
  }
}

describe.each(routes)("public error cause ownership: $name", ({ run, ownDetailsOption }) => {
  afterEach(() => __resetFsSafeNativeConfigForTest());

  it.each(cases)("retains the cause/details shape for $name", async ({ value, writeCode }) => {
    const { directory, scoped } = await fixture(value);
    const cause = value instanceof Error ? value : undefined;
    const { error, inherited, optionReads } = await captureWithInheritedDetails(() => run(scoped), cause);
    expect(error).toBeInstanceOf(FsSafeError);
    expect(error).toMatchObject({ code: ownDetailsOption ? "path-alias" : writeCode, category: "policy" });
    const failure = error as FsSafeError;
    expect(Object.getOwnPropertyDescriptor(failure, "cause")).toEqual({
      value: cause, writable: true, enumerable: false, configurable: true,
    });
    expect(Object.hasOwn(failure, "details")).toBe(true);
    expect(failure.details).toBe(ownDetailsOption ? undefined : inherited);
    expect(optionReads).toBe(ownDetailsOption ? 0 : 1);
    expect((await fs.readdir(directory)).sort()).toEqual(["nested"]);
    expect(await fs.readdir(path.join(directory, "nested"))).toEqual([]);
  });

  it("preserves an already classified error, primitive cause and exact details", async () => {
    const details = Object.freeze({ phase: "owned", cleanup: "preserved" });
    const primary = new FsSafeError("symlink", "classified failure", { cause: false, details });
    const { scoped } = await fixture(primary);
    const { error } = await captureWithInheritedDetails(() => run(scoped), primary);
    expect(error).toBe(primary);
    expect(primary.cause).toBe(false);
    expect(primary.details).toBe(details);
  });
});
