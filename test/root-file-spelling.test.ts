import fsSync, { type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createRootFileFinalAdmission, observeCanonicalRoot } from "../src/root-file-final-admission.js";
import { openRootFile, openRootFileSync } from "../src/root-file.js";
import { realpathSync } from "../src/realpath.js";
import { safeRealpathSync } from "../src/path.js";
import { itPosix, itWin32, useRealTempDirs, useTempDirs } from "./helpers/vitest.js";

const { tempRoot: rawTempRoot } = useTempDirs();
const { tempRoot, tempDirs } = useRealTempDirs();
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const shortRoot = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\boundary";
const nativeRoot = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\boundary";

function directoryStat(dev = 11n, ino = 22n): BigIntStats {
  return {
    dev, ino, isDirectory: () => true, isSymbolicLink: () => false,
  } as BigIntStats;
}

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", originalPlatform);
});

const configuredRoot = "/fixture/clawd";
const physicalRoot = "/fixture/Clawd";

function simulateWindows() {
  Object.defineProperty(process, "platform", { value: "win32" });
}

function observeSpelling(configured: string, physical: string) {
  const inspect = vi.spyOn(fsSync, "lstatSync").mockImplementation((() => directoryStat()) as typeof fsSync.lstatSync);
  const resolve = vi.spyOn(realpathSync, "native").mockReturnValue(physical);
  expect(observeCanonicalRoot(fsSync, configured)).toEqual({
    ok: true, path: physical, identity: { dev: 11n, ino: 22n },
  });
  expect(inspect.mock.calls.map(([candidate]) => candidate)).toEqual([configured, physical]);
  expect(resolve).toHaveBeenCalledExactlyOnceWith(configured);
}

itPosix("binds native POSIX root spelling to its observed identity", () => {
  observeSpelling(configuredRoot, physicalRoot);
});

it("binds the native Windows root spelling to the already observed identity", () => {
  simulateWindows();
  observeSpelling(shortRoot, nativeRoot);
});

it("does not repeat metadata inspection when native Windows root spelling is unchanged", () => {
  simulateWindows();
  const lstat = vi.spyOn(fsSync, "lstatSync").mockImplementation((() =>
    directoryStat()) as typeof fsSync.lstatSync);
  vi.spyOn(realpathSync, "native").mockReturnValue(nativeRoot);

  expect(observeCanonicalRoot(fsSync, nativeRoot)).toEqual({
    ok: true, path: nativeRoot, identity: { dev: 11n, ino: 22n },
  });
  expect(lstat).toHaveBeenCalledExactlyOnceWith(nativeRoot, { bigint: true });
});

function rejectSpelling(configured: string, physical: string, scenario: string) {
  vi.spyOn(realpathSync, "native").mockReturnValue(physical);
  const lstat = vi.spyOn(fsSync, "lstatSync").mockImplementation(((candidate: fsSync.PathLike) => {
    if (candidate === configured) return directoryStat();
    if (scenario === "missing") throw Object.assign(new Error("gone"), { code: "ENOENT" });
    if (scenario === "replacement") return directoryStat(11n, 23n);
    if (scenario === "unknown") return directoryStat(0n);
    return { ...directoryStat(), isSymbolicLink: () => true };
  }) as typeof fsSync.lstatSync);
  expect(observeCanonicalRoot(fsSync, configured)).toMatchObject({
    ok: false, error: { code: "path-mismatch" },
  });
  return lstat;
}

itPosix.each(["replacement", "symlink", "missing"])(
  "rejects %s while binding native POSIX root spelling",
  scenario => { rejectSpelling(configuredRoot, physicalRoot, scenario); },
);

it.each(["replacement", "unknown", "symlink", "missing"])(
  "rejects a canonical Windows root with %s identity evidence",
  scenario => {
    simulateWindows();
    const lstat = rejectSpelling(shortRoot, nativeRoot, scenario);
    expect(lstat).toHaveBeenCalledTimes(scenario === "unknown" ? 3 : 2);
  },
);

it("rejects an initial root symlink before canonicalization can erase it", () => {
  simulateWindows();
  vi.spyOn(fsSync, "lstatSync").mockImplementation((() => ({
    ...directoryStat(), isSymbolicLink: () => true,
  })) as typeof fsSync.lstatSync);
  const resolve = vi.spyOn(realpathSync, "native");

  expect(observeCanonicalRoot(fsSync, shortRoot)).toMatchObject({
    ok: false, error: { code: "path-mismatch" },
  });
  expect(resolve).not.toHaveBeenCalled();
});

it("preserves custom-adapter observation and resolver ownership", () => {
  simulateWindows();
  const native = vi.spyOn(realpathSync, "native");
  const resolve = vi.fn();
  const inspect = vi.fn(() => directoryStat());

  expect(observeCanonicalRoot({
    lstatSync: inspect as unknown as typeof fsSync.lstatSync,
    realpathSync: resolve as unknown as typeof fsSync.realpathSync,
  }, shortRoot)).toEqual({
    ok: true, path: shortRoot, identity: { dev: 11n, ino: 22n },
  });
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(native).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

it("rejects a namespace alias returned while normalizing the Windows root", () => {
  simulateWindows();
  const inspect = vi.spyOn(fsSync, "lstatSync").mockImplementation((() =>
    directoryStat()) as typeof fsSync.lstatSync);
  vi.spyOn(realpathSync, "native").mockReturnValue(`${nativeRoot}::$INDEX_ALLOCATION`);

  expect(observeCanonicalRoot(fsSync, shortRoot)).toMatchObject({
    ok: false, error: { code: "invalid-path", details: { reason: "windows-path-alias" } },
  });
  expect(inspect).toHaveBeenCalledExactlyOnceWith(shortRoot, { bigint: true });
});

it.each(["\\\\?\\C:\\", "\\\\.\\C:\\"])("dispatches the admitted namespaced root %s", rootPath => {
  simulateWindows();
  const inspect = vi.spyOn(fsSync, "lstatSync").mockImplementation((() =>
    directoryStat()) as typeof fsSync.lstatSync);
  const resolve = vi.spyOn(realpathSync, "native").mockReturnValue("C:\\");

  expect(observeCanonicalRoot(fsSync, rootPath)).toEqual({
    ok: true, path: "C:\\", identity: { dev: 11n, ino: 22n },
  });
  expect(resolve).toHaveBeenCalledExactlyOnceWith("C:\\");
  expect(inspect.mock.calls.map(([candidate]) => candidate)).toEqual(["C:\\", "C:\\"]);
});

it("rejects a final canonical stream alias before its identity lookup", () => {
  simulateWindows();
  const inspect = vi.fn(() => directoryStat());
  const resolve = vi.fn(() => `${shortRoot}\\value:payload`);
  const admission = createRootFileFinalAdmission({
    lstatSync: inspect as unknown as typeof fsSync.lstatSync,
    realpathSync: resolve as unknown as typeof fsSync.realpathSync,
  }, { ok: true, path: shortRoot, identity: { dev: 11n, ino: 22n } }, "fixture root");

  expect(() => admission({
    path: `${shortRoot}\\value`,
    descriptorIdentity: directoryStat(),
  })).toThrow(expect.objectContaining({
    code: "invalid-path", details: { reason: "windows-path-alias" },
  }));
  expect(inspect).toHaveBeenCalledExactlyOnceWith(shortRoot, { bigint: true });
});

const modes = (["async", "sync"] as const).flatMap(mode => [false, true].map(explicit => ({ mode, explicit })));

async function checkOpen(
  { mode, explicit }: (typeof modes)[number],
  rootPath: string, absolutePath: string, boundaryLabel: string, physical: string,
) {
  const params = { rootPath, absolutePath, boundaryLabel,
    ...(explicit ? { rootRealPath: fsSync.realpathSync(rootPath) } : {}),
  };
  const opened = mode === "async" ? await openRootFile(params) : openRootFileSync(params);
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw opened.error;
  try {
    expect(opened.rootRealPath).toBe(fsSync.realpathSync.native(physical));
    expect(opened.path).toBe(fsSync.realpathSync.native(absolutePath));
    expect(fsSync.readFileSync(opened.fd, "utf8")).toBe("inside");
  } finally {
    fsSync.closeSync(opened.fd);
  }
}

itWin32.each(modes)("opens raw Windows temp-root spelling ($mode, rootRealPath=$explicit)", async options => {
  const boundary = await rawTempRoot("fs-safe-raw-root-spelling-");
  const target = path.join(boundary, "value.txt");
  await fs.writeFile(target, "inside");
  await checkOpen(options, boundary, target, "raw temp root", boundary);
});

async function mixedCaseRoot(prefix: string, context: { skip(): never }) {
  const container = await tempRoot(prefix);
  const physical = path.join(container, "Clawd");
  const configured = path.join(container, "clawd");
  await fs.mkdir(physical);
  if (!fsSync.existsSync(configured)) context.skip();
  await fs.writeFile(path.join(physical, "SKILL.md"), "inside");
  return { physical, configured, target: path.join(configured, "SKILL.md") };
}

it.runIf(process.platform === "darwin").for(modes)(
  "opens a mixed-case APFS root ($mode, rootRealPath=$explicit)", async (options, context) => {
    const { physical, configured, target } = await mixedCaseRoot("fs-safe-case-root-", context);
    await checkOpen(options, configured, target, "skill root", physical);
  },
);

it.runIf(process.platform === "darwin")("resolves a mixed-case APFS path to the spelling guarded opens return", async context => {
  const { configured, target } = await mixedCaseRoot("fs-safe-case-realpath-", context);
  const opened = openRootFileSync({
    rootPath: configured, absolutePath: target, boundaryLabel: "skill root",
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw opened.error;
  fsSync.closeSync(opened.fd);

  expect(safeRealpathSync(configured)).toBe(opened.rootRealPath);
  expect(safeRealpathSync(target)).toBe(opened.path);
});

itPosix("keeps differently cased directories distinct on a case-sensitive filesystem", async context => {
  const container = await tempRoot("fs-safe-distinct-case-root-");
  const trusted = path.join(container, "Clawd");
  const outside = path.join(container, "clawd");
  await fs.mkdir(trusted);
  if (fsSync.existsSync(outside)) context.skip();
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "SKILL.md"), "outside");
  const target = path.join(outside, "SKILL.md");
  expect(openRootFileSync({
    rootPath: trusted, absolutePath: target, boundaryLabel: "skill root",
  })).toMatchObject({
    ok: false, reason: "validation", error: { message: expect.stringContaining("Path escapes skill root") },
  });
  const observed = observeCanonicalRoot(fsSync, trusted);
  expect(observed.ok).toBe(true);
  if (!observed.ok) throw observed.error;
  const admit = createRootFileFinalAdmission(fsSync, observed, "skill root");
  expect(() => admit({ path: target, descriptorIdentity: fsSync.statSync(target, { bigint: true }) }))
    .toThrow(expect.objectContaining({ code: "outside-workspace" }));
});

async function traversalFixture(prefix: string) {
  const dir = await tempRoot(prefix);
  await fs.mkdir(path.join(dir, "deep", "dir"), { recursive: true });
  await fs.writeFile(path.join(dir, "value"), "lexical bytes");
  await fs.writeFile(path.join(dir, "deep", "value"), "canonical bytes");
  await fs.symlink(path.join(dir, "deep", "dir"), path.join(dir, "link"),
    process.platform === "win32" ? "junction" : "dir");
  return dir;
}

function expectContents(opened: ReturnType<typeof openRootFileSync>, contents: string) {
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw opened.error;
  try { expect(fsSync.readFileSync(opened.fd, "utf8")).toBe(contents); }
  finally { fsSync.closeSync(opened.fd); }
}

it.each(["async", "sync"].flatMap(mode => [false, true].map(rejectSymlinks => ({ mode, rejectSymlinks }))))(
  "$mode retains symlink/parent traversal before opening (reject=$rejectSymlinks)",
  async ({ mode, rejectSymlinks }) => {
    const dir = await traversalFixture("fs-safe-root-file-raw-");
    const params = {
      absolutePath: `${dir}${path.sep}link${path.sep}..${path.sep}value`,
      rootPath: dir, boundaryLabel: "fixture", rejectSymlinks,
    };
    const opened = mode === "async" ? await openRootFile(params) : openRootFileSync(params);
    if (rejectSymlinks) {
      if (opened.ok) fsSync.closeSync(opened.fd);
      expect(opened).toMatchObject({ ok: false, reason: "validation", error: { code: "symlink" } });
    } else {
      expectContents(opened, "canonical bytes");
    }
  },
);

it.runIf(process.platform === "win32").each(
  ["async", "sync"].flatMap(mode => ["drive-relative", "root-relative", "mixed-root-relative"].map(form => ({ mode, form }))),
)(
  "$mode preserves $form inputs while rejecting stream aliases",
  async ({ mode, form }) => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(process.cwd(), ".fs-safe-root-file-drive-")));
    tempDirs.push(dir);
    const target = path.join(dir, "value");
    await fs.writeFile(target, "drive-relative bytes");
    const drive = path.parse(target).root.slice(0, 2);
    let input = `${drive}${path.relative(path.resolve(drive), target)}`;
    if (form !== "drive-relative") {
      input = target.slice(drive.length);
      if (form === "mixed-root-relative") input = input.replaceAll("\\", "/");
    }
    const params = { rootPath: dir, absolutePath: input, boundaryLabel: "fixture" };
    const opened = mode === "async" ? await openRootFile(params) : openRootFileSync(params);
    expectContents(opened, "drive-relative bytes");

    const streamParams = { ...params, absolutePath: `${input}:hidden` };
    const stream = mode === "async" ? await openRootFile(streamParams) : openRootFileSync(streamParams);
    expect(stream).toMatchObject({
      ok: false,
      reason: "validation",
      error: { code: "invalid-path", details: { reason: "windows-path-alias" } },
    });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("drive-relative bytes");
  },
);

it.runIf(process.platform === "win32").each(["async", "sync"])(
  "%s preserves raw parent traversal in drive-relative inputs",
  async mode => {
    const dir = await traversalFixture("fs-safe-root-file-drive-parent-");
    const drive = path.parse(dir).root.slice(0, 2);
    const relativeDir = path.relative(path.resolve(drive), dir);
    const driveRelative = `${drive}${relativeDir}${path.sep}link${path.sep}..${path.sep}value`;
    const params = {
      rootPath: dir,
      absolutePath: driveRelative,
      boundaryLabel: "fixture",
      rejectSymlinks: false,
    };
    const opened = mode === "async" ? await openRootFile(params) : openRootFileSync(params);
    expectContents(opened, "canonical bytes");
  },
);

it.runIf(process.platform === "win32").each(["async", "sync"])(
  "%s rejects a traversed drive-relative stream component before filesystem access",
  async mode => {
    const dir = await tempRoot("fs-safe-root-file-drive-stream-parent-");
    const drive = path.parse(dir).root.slice(0, 2);
    const relativeDir = path.relative(path.resolve(drive), dir);
    const driveRelative = `${drive}${relativeDir}${path.sep}blocked:stream${path.sep}..${path.sep}value`;
    const probes = (["lstatSync", "statSync", "existsSync", "readlinkSync", "openSync", "fstatSync"] as const)
      .map(method => vi.spyOn(fsSync, method));
    const realpath = vi.spyOn(fsSync.realpathSync, "native");
    try {
      const params = { rootPath: dir, absolutePath: driveRelative, boundaryLabel: "fixture" };
      const opened = mode === "async" ? await openRootFile(params) : openRootFileSync(params);
      expect(opened).toMatchObject({
        ok: false,
        reason: "validation",
        error: { code: "invalid-path", details: { reason: "windows-path-alias" } },
      });
      for (const probe of [...probes, realpath]) {
        expect(probe).not.toHaveBeenCalled();
      }
    } finally {
      vi.restoreAllMocks();
    }
  },
);
