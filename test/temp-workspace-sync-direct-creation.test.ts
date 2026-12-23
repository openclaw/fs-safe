import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  useWorkspaceFixture,
  observeSyncOpen, tempWorkspaceSyncWithUmask022, withUmask, projectSafeIdentity,
} from "./helpers/temp-workspace.js";
import { tempWorkspace, tempWorkspaceSync } from "../src/temp.js";
import * as cleanup from "../src/temp-cleanup.js";
import { TempWorkspaceCleanupCapability } from "../src/temp-workspace-owner.js";

const { tempRoot } = useWorkspaceFixture();
const supportsDirectRequestedMode = process.platform === "linux" || process.platform === "darwin";

function isDirectChild(rootDir: string, name: unknown): name is string {
  return typeof name === "string" && path.dirname(name) === rootDir &&
    /^workspace-[A-Za-z0-9]{6}$/.test(path.basename(name));
}

function requestedMode(rootDir: string) {
  return { rootDir, prefix: "workspace-", dirMode: 0o750 };
}

function collision(): NodeJS.ErrnoException {
  return Object.assign(new Error("temp workspace name collision"), { code: "EEXIST" });
}

function collideOnce(rootDir: string, change: (mkdir: typeof fsSync.mkdirSync) => void) {
  const mkdir = fsSync.mkdirSync.bind(fsSync);
  const paths: string[] = [];
  vi.spyOn(fsSync, "mkdirSync").mockImplementation((...args) => {
    if (!isDirectChild(rootDir, args[0])) return mkdir(...args);
    paths.push(args[0]);
    mkdir(...args);
    fsSync.writeFileSync(path.join(args[0], "keep"), "collision winner");
    change(mkdir);
    throw collision();
  });
  return paths;
}

describe.runIf(supportsDirectRequestedMode)("sync requested-mode direct creation", () => {
  it("retries an exclusive collision without inspecting, adopting, or cleaning its winner", async () => {
    const rootDir = await tempRoot("fs-safe-workspace-direct-collision-");
    const mkdir = fsSync.mkdirSync.bind(fsSync);
    const directPaths: string[] = [];
    let winner = "";
    let successfulInitialMode: number | undefined;
    vi.spyOn(fsSync, "mkdirSync").mockImplementation((...args) => {
      if (!isDirectChild(rootDir, args[0])) return mkdir(...args);
      directPaths.push(args[0]);
      const result = mkdir(...args);
      if (directPaths.length === 1) {
        winner = args[0];
        fsSync.writeFileSync(path.join(winner, "keep"), "collision winner");
        throw collision();
      }
      successfulInitialMode = fsSync.statSync(args[0]).mode & 0o7777;
      return result;
    });
    const lstatSpy = vi.spyOn(fsSync, "lstatSync");
    const openSpy = vi.spyOn(fsSync, "openSync");
    const fchmod = vi.spyOn(fsSync, "fchmodSync");
    const prepare = vi.spyOn(TempWorkspaceCleanupCapability.prototype, "prepareChildCreation");
    const register = vi.spyOn(cleanup, "registerTempPathForExit");
    const workspace = tempWorkspaceSyncWithUmask022(requestedMode(rootDir));
    expect(directPaths.length).toBeGreaterThanOrEqual(2);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(successfulInitialMode).toBeDefined();
    expect(workspace.dir).toBe(directPaths.at(-1));
    expect(workspace.dir).not.toBe(winner);
    expect(lstatSpy.mock.calls.filter(([name]) => name === winner)).toHaveLength(0);
    expect(openSpy.mock.calls.filter(([name]) => name === winner)).toHaveLength(0);
    expect(fchmod).toHaveBeenCalledTimes(successfulInitialMode === 0o750 ? 0 : 1);
    expect(fsSync.statSync(workspace.dir).mode & 0o7777).toBe(0o750);
    expect(register.mock.calls.map(([name]) => name)).toEqual([workspace.dir]);
    expect(workspace.cleanup()).toBe("removed");
    expect(await fs.readFile(path.join(winner, "keep"), "utf8")).toBe("collision winner");
  });

  for (const [name, failure, attempts] of [
    ["bounds collisions and releases every provisional descriptor without adoption", collision(), 64],
    ["preserves a direct-create failure and releases provisional descriptor ownership",
      Object.assign(new Error("mkdir rejected"), { code: "EIO" }), 1],
  ] as const) {
    it(name, async () => {
      const rootDir = await tempRoot("fs-safe-workspace-direct-failure-");
      const retained = new Set<number>();
      observeSyncOpen((args, fd) => {
        if (args[0] === rootDir) retained.add(fd);
      });
      const close = fsSync.closeSync.bind(fsSync);
      vi.spyOn(fsSync, "closeSync").mockImplementation(fd => {
        retained.delete(fd);
        close(fd);
      });
      const mkdir = fsSync.mkdirSync.bind(fsSync);
      let creates = 0;
      vi.spyOn(fsSync, "mkdirSync").mockImplementation((...args) => {
        if (!isDirectChild(rootDir, args[0])) return mkdir(...args);
        creates++;
        throw failure.code === "EEXIST" ? collision() : failure;
      });
      const prepare = vi.spyOn(TempWorkspaceCleanupCapability.prototype, "prepareChildCreation");
      const register = vi.spyOn(cleanup, "registerTempPathForExit");
      const fchmod = vi.spyOn(fsSync, "fchmodSync");
      const create = () => tempWorkspaceSync(requestedMode(rootDir));
      if (failure.code === "EEXIST") expect(create).toThrow(expect.objectContaining({ code: "EEXIST" }));
      else expect(create).toThrow(failure);
      expect(creates).toBe(attempts);
      expect(prepare).toHaveBeenCalledTimes(attempts);
      expect(register).not.toHaveBeenCalled();
      expect(fchmod).not.toHaveBeenCalled();
      expect(retained).toEqual(new Set());
      expect(await fs.readdir(rootDir)).toEqual([]);
    });
  }

  it("rechecks the full parent fence after a collision and rejects replacement", async () => {
    const base = await tempRoot("fs-safe-workspace-direct-retry-parent-");
    const rootDir = path.join(base, "root");
    const originalRoot = path.join(base, "root-original");
    await fs.mkdir(rootDir, { mode: 0o700 });
    const attempts = collideOnce(rootDir, (mkdir) => {
      fsSync.renameSync(rootDir, originalRoot);
      mkdir(rootDir, { mode: 0o700 });
    });
    const prepare = vi.spyOn(TempWorkspaceCleanupCapability.prototype, "prepareChildCreation");
    const lstat = vi.spyOn(fsSync, "lstatSync");
    const fchmod = vi.spyOn(fsSync, "fchmodSync");
    const register = vi.spyOn(cleanup, "registerTempPathForExit");
    expect(() => tempWorkspaceSync(requestedMode(rootDir)))
      .toThrowError(expect.objectContaining({ code: "path-mismatch" }));
    expect(attempts).toHaveLength(1);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(lstat.mock.calls.filter(([name]) => name === attempts[0])).toHaveLength(0);
    expect(fchmod).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(await fs.readdir(rootDir)).toEqual([]);
    expect(await fs.readFile(path.join(originalRoot, path.basename(attempts[0]!), "keep"), "utf8"))
      .toBe("collision winner");
  });

  it("rejects replaced ancestry even when the leaf root inode is preserved", async () => {
    const base = await tempRoot("fs-safe-workspace-direct-retry-ancestor-");
    const ancestor = path.join(base, "ancestor");
    const originalAncestor = path.join(base, "ancestor-original");
    const rootDir = path.join(ancestor, "root");
    await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
    const rootIdentity = await fs.stat(rootDir, { bigint: true });
    const attempts = collideOnce(rootDir, () => {
      fsSync.renameSync(ancestor, originalAncestor);
      fsSync.symlinkSync(originalAncestor, ancestor, "dir");
    });
    const prepare = vi.spyOn(TempWorkspaceCleanupCapability.prototype, "prepareChildCreation");
    const register = vi.spyOn(cleanup, "registerTempPathForExit");
    // Replay observes the replacement symlink before it can compare the preserved leaf inode.
    expect(() => tempWorkspaceSync(requestedMode(rootDir)))
      .toThrowError(expect.objectContaining({ code: "not-file" }));
    const currentRoot = await fs.stat(rootDir, { bigint: true });
    expect(currentRoot.dev).toBe(rootIdentity.dev);
    expect(currentRoot.ino).toBe(rootIdentity.ino);
    expect(attempts).toHaveLength(1);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(register).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(attempts[0]!, "keep"), "utf8")).toBe("collision winner");
  });

  it.each([
    ["owner", "not-owned"],
    ["mode", "insecure-permissions"],
    ["descriptor", "path-mismatch"],
  ] as const)("rejects a replayed parent %s mismatch", async (kind, code) => {
    const rootDir = await tempRoot("fs-safe-workspace-direct-retry-security-");
    let parentFd: number | undefined;
    observeSyncOpen((args, fd) => {
      if (args[0] === rootDir) parentFd = fd;
    });
    let replay = false;
    const lstat = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((name, options) => {
      const stat = lstat(name, options)!;
      if (!replay || name !== rootDir) return stat;
      if (kind === "owner") {
        (stat as { uid: number | bigint }).uid = typeof stat.uid === "bigint"
          ? BigInt(process.geteuid!()) + 1n
          : process.geteuid!() + 1;
      } else if (kind === "mode") {
        (stat as { mode: number | bigint }).mode = typeof stat.mode === "bigint"
          ? stat.mode | 0o022n
          : stat.mode | 0o022;
      }
      return stat;
    });
    const fstat = fsSync.fstatSync.bind(fsSync);
    vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
      const stat = fstat(fd, options);
      if (replay && kind === "descriptor" && fd === parentFd) {
        (stat as { ino: number | bigint }).ino = typeof stat.ino === "bigint"
          ? stat.ino + 1n
          : stat.ino + 1;
      }
      return stat;
    });
    const attempts = collideOnce(rootDir, () => {
      replay = true;
    });
    const prepare = vi.spyOn(TempWorkspaceCleanupCapability.prototype, "prepareChildCreation");
    const close = vi.spyOn(fsSync, "closeSync");
    const register = vi.spyOn(cleanup, "registerTempPathForExit");
    expect(() => tempWorkspaceSync(requestedMode(rootDir)))
      .toThrowError(expect.objectContaining({ code }));
    expect(parentFd).toBeDefined();
    expect(attempts).toHaveLength(1);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(close.mock.calls.filter(([fd]) => fd === parentFd)).toHaveLength(1);
    expect(register).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(attempts[0]!, "keep"), "utf8")).toBe("collision winner");
  });
});

describe.runIf(supportsDirectRequestedMode)("sync direct child descriptor admission", () => {
  it.each([0o700, 0o500, 0o1700])(
    "keeps non-eligible sync mode %o on mkdtemp",
    async (dirMode) => {
      const rootDir = await tempRoot("fs-safe-workspace-nondirect-mode-");
      const direct = vi.spyOn(fsSync, "mkdirSync");
      const mkdtemp = vi.spyOn(fsSync, "mkdtempSync");
      const workspace = tempWorkspaceSync({ rootDir, prefix: "workspace-", dirMode });
      try {
        expect(fsSync.lstatSync(workspace.dir).mode & 0o7777).toBe(dirMode);
        expect(direct.mock.calls.filter(([name]) => isDirectChild(rootDir, name))).toHaveLength(0);
        expect(mkdtemp).toHaveBeenCalledTimes(1);
      } finally {
        fsSync.chmodSync(workspace.dir, 0o700);
        expect(workspace.cleanup()).toBe("removed");
      }
    },
  );

  it("keeps async requested-mode creation on mkdtemp", async () => {
    const rootDir = await tempRoot("fs-safe-workspace-async-nondirect-");
    const direct = vi.spyOn(fsSync, "mkdirSync");
    const mkdtemp = vi.spyOn(fs, "mkdtemp");
    const workspace = await tempWorkspace(requestedMode(rootDir));
    expect(direct.mock.calls.filter(([name]) => isDirectChild(rootDir, name))).toHaveLength(0);
    expect(mkdtemp).toHaveBeenCalledTimes(1);
    expect(await workspace.cleanup()).toBe("removed");
  });

  it.each([0o720, 0o702])("rejects unsafe sync mode %o before either creator", async (dirMode) => {
    const rootDir = await tempRoot("fs-safe-workspace-unsafe-nondirect-");
    const direct = vi.spyOn(fsSync, "mkdirSync");
    const mkdtemp = vi.spyOn(fsSync, "mkdtempSync");
    expect(() => tempWorkspaceSync({ rootDir, prefix: "workspace-", dirMode }))
      .toThrowError(expect.objectContaining({ code: "insecure-permissions" }));
    expect(direct.mock.calls.filter(([name]) => isDirectChild(rootDir, name))).toHaveLength(0);
    expect(mkdtemp).not.toHaveBeenCalled();
  });

  it.each([
    ["ordinary", 0o022, 0o750, 0, 1],
    ["restrictive umask", 0o077, 0o700, 1, 2],
  ] as const)("uses the one-shot exact receipt for %s creation", async (
    _label, umask, expectedInitialMode, expectedChmods, expectedLstats,
  ) => {
    const rootDir = await tempRoot("fs-safe-workspace-direct-receipt-");
    let child = "";
    let initialMode: number | undefined;
    const counts = { fstat: 0, lstat: 0, exactFstat: 0, exactLstat: 0, chmod: 0 };
    let fstatsAtChmod: number | undefined;
    let lstatsAtChmod: number | undefined;
    let childOpenFlags: number | undefined;
    const childFds = new Set<number>();
    type Identity = { dev: number | bigint; ino: number | bigint };
    let realChild: { dev: bigint; ino: bigint } | undefined;
    function projectChild(stat: Identity) {
      if (!realChild) return;
      const matches = (value: number | bigint, exact: bigint) =>
        typeof value === "bigint" ? value === exact : value === Number(exact);
      if (matches(stat.dev, realChild.dev) && matches(stat.ino, realChild.ino)) {
        projectSafeIdentity(stat, { dev: 811, ino: 1811 });
      }
    }
    const mkdir = fsSync.mkdirSync.bind(fsSync);
    vi.spyOn(fsSync, "mkdirSync").mockImplementation((...args) => {
      const result = mkdir(...args);
      if (isDirectChild(rootDir, args[0])) {
        child = args[0];
        initialMode = fsSync.statSync(child).mode & 0o7777;
      }
      return result;
    });
    observeSyncOpen((args, fd) => {
      if (isDirectChild(rootDir, args[0])) {
        childFds.add(fd);
        if (typeof args[1] === "number") childOpenFlags = args[1];
      }
    });
    const fstat = fsSync.fstatSync.bind(fsSync);
    vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
      const stat = fstat(fd, options);
      if (childFds.has(fd)) {
        if (!realChild && typeof stat.dev === "bigint" && typeof stat.ino === "bigint") {
          realChild = { dev: stat.dev, ino: stat.ino };
        }
        projectChild(stat);
        counts.fstat += 1;
        if (options?.bigint === true) counts.exactFstat += 1;
      }
      return stat;
    });
    const lstat = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((name, options) => {
      const stat = lstat(name, options)!;
      projectChild(stat);
      if (name === child) {
        counts.lstat += 1;
        if (options?.bigint === true) counts.exactLstat += 1;
      }
      return stat;
    });
    const fchmod = fsSync.fchmodSync.bind(fsSync);
    vi.spyOn(fsSync, "fchmodSync").mockImplementation((fd, mode) => {
      if (childFds.has(fd)) {
        counts.chmod += 1;
        fstatsAtChmod = counts.fstat;
        lstatsAtChmod = counts.lstat;
      }
      return fchmod(fd, mode);
    });
    const close = fsSync.closeSync.bind(fsSync);
    let childCloses = 0;
    vi.spyOn(fsSync, "closeSync").mockImplementation((fd) => {
      if (childFds.has(fd)) childCloses += 1;
      return close(fd);
    });
    const register = vi.spyOn(cleanup, "registerTempPathForExit");
    const workspace = withUmask(umask, () => tempWorkspaceSync(requestedMode(rootDir)));
    expect(workspace.dir).toBe(child);
    expect(initialMode).toBe(expectedInitialMode);
    expect(childOpenFlags! & fsSync.constants.O_NOFOLLOW).toBe(fsSync.constants.O_NOFOLLOW);
    expect(childOpenFlags! & fsSync.constants.O_DIRECTORY).toBe(fsSync.constants.O_DIRECTORY);
    expect(counts).toEqual({
      fstat: 2, lstat: expectedLstats, exactFstat: 1, exactLstat: 0, chmod: expectedChmods,
    });
    expect(fstatsAtChmod).toBe(expectedChmods ? 1 : undefined);
    expect(lstatsAtChmod).toBe(expectedChmods ? 1 : undefined);
    expect(childCloses).toBe(1);
    expect(register.mock.calls.map(([name]) => name)).toEqual([child]);
    expect(workspace.cleanup()).toBe("removed");
    expect(childCloses).toBe(1);
  });

  function observeChild(rootDir: string) {
    const child = { name: "", fd: undefined as number | undefined };
    observeSyncOpen((args, fd) => {
      if (!isDirectChild(rootDir, args[0])) return;
      child.name = args[0];
      child.fd = fd;
    });
    return child;
  }

  it("rejects a replacement made from the exact descriptor observation", async () => {
    const rootDir = await tempRoot("fs-safe-workspace-direct-fstat-race-");
    let swapped = false;
    const child = observeChild(rootDir);
    const fstat = fsSync.fstatSync.bind(fsSync);
    vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
      const stat = fstat(fd, options);
      if (fd === child.fd && !swapped) {
        swapped = true;
        fsSync.renameSync(child.name, `${child.name}.original`);
        fsSync.mkdirSync(child.name, { mode: 0o750 });
        fsSync.writeFileSync(path.join(child.name, "keep"), "replacement");
      }
      return stat;
    });
    const close = vi.spyOn(fsSync, "closeSync");
    const fchmod = vi.spyOn(fsSync, "fchmodSync");
    const register = vi.spyOn(cleanup, "registerTempPathForExit");
    expect(() => tempWorkspaceSyncWithUmask022(requestedMode(rootDir)))
      .toThrowError(expect.objectContaining({ code: "path-mismatch" }));
    expect(swapped).toBe(true);
    expect(fchmod).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(close.mock.calls.filter(([fd]) => fd === child.fd)).toHaveLength(1);
    expect(await fs.readFile(path.join(child.name, "keep"), "utf8")).toBe("replacement");
    expect(fsSync.lstatSync(`${child.name}.original`).isDirectory()).toBe(true);
  });

  it("treats an observed inherited special bit as requiring descriptor correction", async () => {
    const rootDir = await tempRoot("fs-safe-workspace-direct-special-observation-");
    let injected = false;
    const child = observeChild(rootDir);
    const fstat = fsSync.fstatSync.bind(fsSync);
    vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
      const stat = fstat(fd, options);
      if (!injected && fd === child.fd && typeof stat.mode === "bigint") {
        stat.mode |= 0o2000n;
        injected = true;
      }
      return stat;
    });
    const fchmod = fsSync.fchmodSync.bind(fsSync);
    let childChmods = 0;
    vi.spyOn(fsSync, "fchmodSync").mockImplementation((fd, mode) => {
      if (fd === child.fd) childChmods += 1;
      return fchmod(fd, mode);
    });
    const workspace = tempWorkspaceSyncWithUmask022(requestedMode(rootDir));
    expect(injected).toBe(true);
    expect(childChmods).toBe(1);
    expect(fsSync.lstatSync(workspace.dir).mode & 0o7777).toBe(0o750);
    expect(workspace.cleanup()).toBe("removed");
  });

  it.each(["identity", "fstat"] as const)(
    "closes an unadmitted child descriptor after an initial %s failure",
    async (kind) => {
      const rootDir = await tempRoot("fs-safe-workspace-direct-fstat-failure-");
      const failure = Object.assign(new Error("child fstat rejected"), { code: "EIO" });
      const child = observeChild(rootDir);
      const fstat = fsSync.fstatSync.bind(fsSync);
      const fstatSpy = vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
        if (fd !== child.fd) return fstat(fd, options);
        if (kind === "fstat") throw failure;
        const stat = fstat(fd, options);
        (stat as unknown as { dev: number; ino: number }).dev = Number(stat.dev);
        (stat as unknown as { dev: number; ino: number }).ino = Number(stat.ino);
        return stat;
      });
      const close = vi.spyOn(fsSync, "closeSync");
      const register = vi.spyOn(cleanup, "registerTempPathForExit");
      const operation = () => tempWorkspaceSyncWithUmask022(requestedMode(rootDir));
      if (kind === "fstat") expect(operation).toThrow(failure);
      else expect(operation).toThrowError(expect.objectContaining({ code: "path-mismatch" }));
      fstatSpy.mockRestore();
      expect(child.name).not.toBe("");
      expect(register).not.toHaveBeenCalled();
      expect(close.mock.calls.filter(([fd]) => fd === child.fd)).toHaveLength(1);
      expect(() => fsSync.fstatSync(child.fd!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
      expect(fsSync.lstatSync(child.name).isDirectory()).toBe(true);
    },
  );

  it("preserves a child-open failure and releases parent descriptor ownership", async () => {
    const rootDir = await tempRoot("fs-safe-workspace-direct-open-failure-");
    const failure = Object.assign(new Error("child open rejected"), { code: "EIO" });
    const parentFds = new Set<number>();
    let child = "";
    const mkdir = fsSync.mkdirSync.bind(fsSync);
    vi.spyOn(fsSync, "mkdirSync").mockImplementation((...args) => {
      const result = mkdir(...args);
      if (isDirectChild(rootDir, args[0])) child = args[0];
      return result;
    });
    const open = fsSync.openSync.bind(fsSync);
    vi.spyOn(fsSync, "openSync").mockImplementation((...args) => {
      const isParent = args[0] === rootDir;
      if (isDirectChild(rootDir, args[0])) throw failure;
      const fd = open(...args);
      if (isParent) parentFds.add(fd);
      return fd;
    });
    const close = fsSync.closeSync.bind(fsSync);
    vi.spyOn(fsSync, "closeSync").mockImplementation((fd) => {
      parentFds.delete(fd);
      return close(fd);
    });
    const register = vi.spyOn(cleanup, "registerTempPathForExit");
    expect(() => tempWorkspaceSyncWithUmask022(requestedMode(rootDir))).toThrow(failure);
    expect(child).not.toBe("");
    expect(register).not.toHaveBeenCalled();
    expect(parentFds).toEqual(new Set());
    expect(fsSync.lstatSync(child).isDirectory()).toBe(true);
  });
});

it.runIf(process.platform === "win32")("keeps Windows requested modes on mkdtemp", async () => {
  const rootDir = await tempRoot("fs-safe-workspace-windows-nondirect-");
  const direct = vi.spyOn(fsSync, "mkdirSync");
  const mkdtemp = vi.spyOn(fsSync, "mkdtempSync");
  const workspace = tempWorkspaceSync(requestedMode(rootDir));
  expect(direct.mock.calls.filter(([name]) => isDirectChild(rootDir, name))).toHaveLength(0);
  expect(mkdtemp).toHaveBeenCalledTimes(1);
  expect(workspace.cleanup()).toBe("removed");
});
