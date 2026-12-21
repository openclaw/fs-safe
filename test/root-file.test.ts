import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

type OpenRootFileParams = import("../src/root-file.js").OpenRootFileParams;
type RootFileOpenFailure = import("../src/root-file.js").RootFileOpenFailure;

const resolveRootPathSyncMock = vi.hoisted(() => vi.fn());
const resolveRootPathMock = vi.hoisted(() => vi.fn());
const openPinnedFileSyncMock = vi.hoisted(() => vi.fn());

vi.mock("../src/root-path.js", () => ({
  resolveRootPathSyncWithCanonicalRootObservation: (
    params: unknown,
    observeRoot: (rootPath: string) => void,
  ) => {
    observeRoot("/real/root");
    return resolveRootPathSyncMock(params, observeRoot);
  },
  resolveRootPathWithCanonicalRootObservation: async (
    params: unknown,
    observeRoot: (rootPath: string) => void | Promise<void>,
  ) => {
    await observeRoot("/real/root");
    return resolveRootPathMock(params, observeRoot);
  },
}));

vi.mock("../src/pinned-open.js", () => ({
  openPinnedFileSync: (...args: unknown[]) => openPinnedFileSyncMock(...args),
  openPinnedFile: async (...args: unknown[]) => openPinnedFileSyncMock(...args),
}));

vi.mock("../src/root-file-final-admission.js", () => ({
  observeCanonicalRoot: (_ioFs: unknown, rootPath: string) => ({
    ok: true,
    path: rootPath,
    identity: { dev: 1n, ino: 2n },
  }),
  observeCanonicalRootAsync: async (rootPath: string) => ({
    ok: true, path: rootPath, identity: { dev: 1n, ino: 2n },
  }),
  createRootFileFinalAdmission: () => () => "/real/admitted",
  createRootFileFinalAdmissionAsync: () => async () => "/real/admitted",
}));

let canUseRootFileOpen: typeof import("../src/root-file.js").canUseRootFileOpen;
let matchRootFileOpenFailure: typeof import("../src/root-file.js").matchRootFileOpenFailure;
let openRootFile: typeof import("../src/root-file.js").openRootFile;
let openRootFileSync: typeof import("../src/root-file.js").openRootFileSync;

describe("root-file", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({
      canUseRootFileOpen,
      matchRootFileOpenFailure,
      openRootFile,
      openRootFileSync,
    } = await import("../src/root-file.js"));
    resolveRootPathSyncMock.mockReset();
    resolveRootPathMock.mockReset();
    openPinnedFileSyncMock.mockReset();
  });

  it("recognizes the required sync fs surface", () => {
    const validFs = {
      openSync() {},
      closeSync() {},
      fstatSync() {},
      lstatSync() {},
      realpathSync() {},
      readFileSync() {},
      constants: {},
    };

    expect(canUseRootFileOpen(validFs as never)).toBe(true);
    expect(canUseRootFileOpen({ ...validFs, openSync: undefined } as never)).toBe(false);
    expect(canUseRootFileOpen({ ...validFs, constants: null } as never)).toBe(false);
  });

  it.each([{ value: {}, expected: true }, { value: null, expected: false }])(
    "inspects a lazy constants object once (supported: $expected)", ({ value, expected }) => {
      const constants = vi.fn().mockReturnValueOnce(value).mockImplementation(() => { throw new Error("second read"); });
      const io = Object.create(fs, { constants: { get: constants } });
      expect(canUseRootFileOpen(io)).toBe(expected);
      expect(constants).toHaveBeenCalledTimes(1);
    },
  );

  it("defers the constants getter until the required methods are available", () => {
    const marker = new Error("constants unavailable");
    const io = Object.create(fs, { constants: { get() { throw marker; } } });
    expect(canUseRootFileOpen(Object.create(io, { readFileSync: { value: undefined } }))).toBe(false);
    let caught: unknown;
    try { canUseRootFileOpen(io); } catch (error) { caught = error; }
    expect(caught).toBe(marker);
  });

  const plugin = { absolutePath: "plugin.json", rootPath: "/workspace", boundaryLabel: "plugin root" };
  const notes = { absolutePath: "notes.txt", rootPath: "/workspace", boundaryLabel: "workspace" };
  const ioFs = { marker: "io" } as never;

  function expectVerifiedOpen(request: typeof plugin, resolve: typeof resolveRootPathMock, policy?: object) {
    const absolutePath = path.resolve(request.absolutePath);
    expect(resolve).toHaveBeenCalledWith({
      ...request, absolutePath, rootCanonicalPath: undefined,
      rejectSymlinks: true, rejectFinalSymlink: false, skipLexicalRootCheck: undefined,
      ...(policy && { policy }),
    }, expect.any(Function));
    expect(openPinnedFileSyncMock).toHaveBeenCalledWith({
      filePath: absolutePath, resolvedPath: `/real/${request.absolutePath}`,
      rejectHardlinks: true, maxBytes: undefined, allowedType: undefined, ioFs,
      finalAdmission: expect.any(Function),
    });
  }

  it("maps sync boundary resolution into verified file opens", () => {
    const stat = { size: 3 } as never;
    resolveRootPathSyncMock.mockReturnValue({ canonicalPath: "/real/plugin.json", rootCanonicalPath: "/real/root" });
    openPinnedFileSyncMock.mockReturnValue({
      ok: true, path: "/real/plugin.json", fd: 7, stat, identity: { dev: 1n, ino: 2n },
    });
    const opened = openRootFileSync({ ...plugin, ioFs });
    expectVerifiedOpen(plugin, resolveRootPathSyncMock);
    expect(opened).toEqual({
      ok: true, path: "/real/plugin.json", fd: 7, stat,
      exactIdentity: { dev: 1n, ino: 2n }, rootRealPath: "/real/root",
    });
  });

  it("returns validation errors when sync boundary resolution throws", () => {
    const error = new Error("outside root");
    resolveRootPathSyncMock.mockImplementation(() => { throw error; });
    expect(openRootFileSync({ ...plugin })).toEqual({ ok: false, reason: "validation", error });
    expect(openPinnedFileSyncMock).not.toHaveBeenCalled();
  });

  it("awaits async boundary resolution before verifying the file", async () => {
    resolveRootPathMock.mockResolvedValue({ canonicalPath: "/real/notes.txt", rootCanonicalPath: "/real/root" });
    openPinnedFileSyncMock.mockReturnValue({ ok: false, reason: "validation", error: new Error("blocked") });
    const opened = await openRootFile({ ...notes, aliasPolicy: { allowFinalSymlinkForUnlink: true }, ioFs });
    expectVerifiedOpen(notes, resolveRootPathMock, {
      allowFinalSymlinkForUnlink: true, allowFinalHardlinkForUnlink: undefined,
    });
    expect(opened).toEqual({ ok: false, reason: "validation", error: expect.any(Error) });
  });

  it("maps async boundary resolution failures to validation errors", async () => {
    const error = new Error("escaped");
    resolveRootPathMock.mockRejectedValue(error);
    expect(await openRootFile({ ...notes })).toEqual({ ok: false, reason: "validation", error });
    expect(openPinnedFileSyncMock).not.toHaveBeenCalled();
  });

  it("snapshots every async option before boundary resolution yields", async () => {
    const gate = Promise.withResolvers<void>();
    resolveRootPathMock.mockImplementation(async () => {
      await gate.promise;
      return {
        canonicalPath: "/real/value",
        rootCanonicalPath: "/real/root",
      };
    });
    openPinnedFileSyncMock.mockReturnValue({
      ok: false,
      reason: "validation",
      error: new Error("finished"),
    });
    const aliasPolicy = {
      allowFinalSymlinkForUnlink: true,
      allowFinalHardlinkForUnlink: false,
    };
    const params: OpenRootFileParams = {
      absolutePath: "/input/value",
      rootPath: "/input/root",
      rootRealPath: "/real/root",
      boundaryLabel: "original boundary",
      aliasPolicy,
      rejectSymlinks: false,
      skipLexicalRootCheck: true,
      maxBytes: 99,
      rejectHardlinks: false,
      allowedType: "file",
    };

    const pending = openRootFile(params);
    params.rootPath = "/changed/root";
    params.rootRealPath = "/changed/real";
    params.boundaryLabel = "changed boundary";
    params.rejectSymlinks = true;
    params.skipLexicalRootCheck = false;
    params.maxBytes = 0;
    params.rejectHardlinks = true;
    params.allowedType = "directory";
    aliasPolicy.allowFinalSymlinkForUnlink = false;
    aliasPolicy.allowFinalHardlinkForUnlink = true;
    gate.resolve();
    await pending;

    expect(resolveRootPathMock).toHaveBeenCalledWith(
      {
        absolutePath: "/input/value",
        rootPath: "/input/root",
        rootCanonicalPath: "/real/root",
        boundaryLabel: "original boundary",
        policy: {
          allowFinalSymlinkForUnlink: true,
          allowFinalHardlinkForUnlink: false,
        },
        rejectSymlinks: false,
        rejectFinalSymlink: false,
        skipLexicalRootCheck: true,
      },
      expect.any(Function),
    );
    expect(openPinnedFileSyncMock).toHaveBeenCalledWith(expect.objectContaining({
      rejectHardlinks: false,
      maxBytes: 99,
      allowedType: "file",
    }));
  });

  it("preserves async getter failure categories while snapshotting", async () => {
    const policyFailure = new Error("policy getter failed");
    const policyResult = await openRootFile({
      absolutePath: "/input/value",
      rootPath: "/input/root",
      boundaryLabel: "fixture",
      get aliasPolicy() {
        throw policyFailure;
      },
    });
    expect(policyResult).toEqual({
      ok: false,
      reason: "validation",
      error: policyFailure,
    });

    const openFailure = new Error("open getter failed");
    await expect(openRootFile({
      absolutePath: "/input/value",
      rootPath: "/input/root",
      boundaryLabel: "fixture",
      get maxBytes(): number {
        throw openFailure;
      },
    })).rejects.toBe(openFailure);
  });

  it("reads async option getters once and shallow-snapshots alias policy", async () => {
    resolveRootPathMock.mockResolvedValue({
      canonicalPath: "/real/value",
      rootCanonicalPath: "/real/root",
    });
    openPinnedFileSyncMock.mockReturnValue({
      ok: false,
      reason: "validation",
      error: new Error("finished"),
    });
    function countReads<T extends object>(values: T) {
      const reads = new Map<PropertyKey, number>();
      const proxy = new Proxy(values, {
        get(target, property, receiver) {
          reads.set(property, (reads.get(property) ?? 0) + 1);
          return Reflect.get(target, property, receiver);
        },
      });
      return { proxy, reads };
    }
    const { proxy: aliasPolicy, reads: aliasReads } = countReads({
      allowFinalSymlinkForUnlink: false,
      allowFinalHardlinkForUnlink: false,
    });
    const values: OpenRootFileParams = {
      absolutePath: "/input/value",
      rootPath: "/input/root",
      rootRealPath: "/real/root",
      boundaryLabel: "fixture",
      aliasPolicy,
      rejectSymlinks: false,
      symlinks: undefined,
      skipLexicalRootCheck: true,
      maxBytes: 9,
      rejectHardlinks: false,
      allowedType: "file",
    };
    const { proxy, reads } = countReads(values);
    await openRootFile(proxy);
    for (const property of [
      "absolutePath", "rootPath", "rootRealPath", "boundaryLabel", "aliasPolicy", "rejectSymlinks",
      "symlinks", "skipLexicalRootCheck", "maxBytes", "rejectHardlinks", "allowedType",
    ]) expect(reads.get(property), property).toBe(1);
    expect(aliasReads.get("allowFinalSymlinkForUnlink")).toBe(1);
    expect(aliasReads.get("allowFinalHardlinkForUnlink")).toBe(1);
  });

  it("matches boundary file failures by reason with fallback support", () => {
    const missing = matchRootFileOpenFailure(
      { ok: false, reason: "path", error: new Error("missing") },
      {
        path: () => "missing",
        fallback: () => "fallback",
      },
    );
    const io = matchRootFileOpenFailure(
      { ok: false, reason: "io", error: new Error("io") },
      {
        io: () => "io",
        fallback: () => "fallback",
      },
    );
    const validation = matchRootFileOpenFailure(
      { ok: false, reason: "validation", error: new Error("blocked") },
      {
        fallback: (failure) => failure.reason,
      },
    );

    expect(missing).toBe("missing");
    expect(io).toBe("io");
    expect(validation).toBe("validation");
  });

  it.each(["path", "validation", "io"] as const)("reads the selected %s handler once", (reason) => {
    let reasonReads = 0;
    const failure = {
      ok: false,
      get reason() { reasonReads++; return reason; },
      error: new Error("open"),
    } as const;
    const reads: string[] = [];
    const callback = function (this: unknown, actual: typeof failure) {
      expect(this).toBe(handlers);
      expect(actual).toBe(failure);
      return undefined;
    };
    const handlers = new Proxy({ fallback: () => "fallback" }, {
      get(_target, name) {
        reads.push(String(name));
        if (name !== reason || reads.length !== 1) throw new Error("unexpected handler lookup");
        return callback;
      },
    });

    expect(matchRootFileOpenFailure(failure, handlers)).toBeUndefined();
    expect(reads).toEqual([reason]);
    expect(reasonReads).toBe(1);
  });

  it("uses fallback for a missing handler and an unknown reason", () => {
    for (const reason of ["io", "toString"]) {
      const failure = { ok: false, reason, error: new Error("open") } as RootFileOpenFailure;
      const handlers = {
        fallback(this: unknown, actual: RootFileOpenFailure) {
          expect(this).toBe(handlers);
          expect(actual).toBe(failure);
          return "fallback";
        },
      };
      expect(matchRootFileOpenFailure(failure, handlers)).toBe("fallback");
    }
  });

  it.each(["lookup", "call"])("retains an exception from handler %s", (site) => {
    const marker = new Error(site);
    const failure = { ok: false, reason: "io", error: new Error("open") } as const;
    const handlers = {
      get io() {
        if (site === "lookup") throw marker;
        return () => { throw marker; };
      },
      fallback: () => { throw new Error("unexpected fallback"); },
    };
    let caught: unknown;
    try { matchRootFileOpenFailure(failure, handlers); } catch (error) { caught = error; }
    expect(caught).toBe(marker);
  });
});
