import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireFileLock, acquireFileLockSync, createFileLockManager } from "../src/file-lock.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { root } from "../src/root.js";
import { createAsyncDirectoryGuard } from "../src/directory-guard.js";
import { fileObservation } from "../src/file-observation.js";
import type { NativeBinding } from "../src/native-binding.js";
import { writeSidecarAtParent } from "../src/sidecar-lock-write.js";
import * as timing from "../src/timing.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const isStage = (name: unknown): name is string => typeof name === "string" && path.basename(name).startsWith(".fs-safe-lock-");
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const retry = { minTimeout: 0, maxTimeout: 0 };
const rootDenial = (filePath: string, code = "EPERM") =>
  Object.assign(new Error("synthetic exclusive-create denial"), { code, syscall: "open", path: filePath });
const exclusive = (flags: unknown) => typeof flags === "number" &&
  (flags & (fs.constants.O_CREAT | fs.constants.O_EXCL)) === (fs.constants.O_CREAT | fs.constants.O_EXCL);

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
  configureFsSafeNative({ mode: "auto" });
});

describe("Windows sidecar lock denials (synthetic classification; real files)", () => {
  beforeEach(() => {
    configureFsSafeNative({ mode: "off" });
    Object.defineProperty(process, "platform", { value: "win32" });
  });
  // Windows denies access to a lock file while a just-unlinked directory entry is
  // still being torn down. Both touch points below observed it in CI as EPERM.
  const denial = (lockPath: string) =>
    Object.assign(new Error(`EPERM: operation not permitted, open '${lockPath}'`), {
      code: "EPERM",
      errno: -4048,
      syscall: "open",
      path: lockPath,
    });

  async function rawLock() {
    const directory = await tempRoot("fs-safe-sidecar-eperm-");
    const target = path.join(directory, "state.json");
    const payload = vi.fn(async () => ({ pid: process.pid }));
    const acquire = (retry: { retries?: number; minTimeout?: number; maxTimeout?: number }) =>
      acquireFileLock(target, { managerKey: directory, staleMs: 60_000, timeoutMs: 1_000, retry, payload });
    return { directory, lockPath: `${target}.lock`, payload, acquire };
  }

  function onStage(inject: (file: string) => void) {
    const open = fsp.open.bind(fsp);
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (isStage(args[0]) && typeof args[1] === "number" && (args[1] & fs.constants.O_EXCL)) {
        inject(String(args[0]));
      }
      return await open(...args);
    });
  }

  for (const { name, retry, attempts } of [
    { name: "keeps the lock-file EPERM when no retry is left", retry: { retries: 0 }, attempts: 1 },
    { name: "retries exactly eight pathed lock-file denials before surfacing EPERM",
      retry: { minTimeout: 1, maxTimeout: 1 }, attempts: 9 },
  ]) {
    it(name, async () => {
      const { acquire, payload } = await rawLock();
      const deny = vi.fn((file: string) => { throw denial(file); });
      onStage(deny);
      await expect(acquire(retry)).rejects.toMatchObject({ code: "EPERM", path: expect.stringContaining(".fs-safe-lock-") });
      expect(deny).toHaveBeenCalledTimes(attempts);
      expect(payload).toHaveBeenCalledTimes(attempts);
    });
  }

  it("propagates an EPERM that names the lock parent", async () => {
    const { directory, acquire, payload } = await rawLock();
    onStage(() => { throw denial(directory); });
    await expect(acquire({ retries: 0 })).rejects.toMatchObject({ code: "EPERM", path: directory });
    expect(payload).toHaveBeenCalledOnce();
  });

  it("propagates an EPERM raised outside the lock file", async () => {
    const { lockPath, acquire, payload } = await rawLock();
    payload.mockImplementation(async () => { throw denial(lockPath); });
    await expect(acquire({ retries: 0 })).rejects.toMatchObject({ code: "EPERM" });
    expect(payload).toHaveBeenCalledOnce();
  });

  it("retries an exclusive create denied mid-teardown", async () => {
    const { lockPath, acquire } = await rawLock();
    let injected = 0;
    onStage(file => {
      if (!injected) {
        injected++;
        throw denial(file);
      }
    });
    const lock = await acquire({ minTimeout: 1, maxTimeout: 2 });
    await lock.release();
    expect(injected).toBe(1);
    await expect(fsp.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retries a contended snapshot read denied mid-teardown", async () => {
    const { lockPath, acquire } = await rawLock();
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    const open = fsp.open.bind(fsp);
    let injected = 0;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (args[0] === lockPath && typeof args[1] === "number" && !injected) {
        injected++;
        await fsp.rm(lockPath, { force: true });
        throw denial(lockPath);
      }
      return await open(...args);
    });
    const lock = await acquire({ minTimeout: 1, maxTimeout: 2 });
    await lock.release();
    expect(injected).toBe(1);
    await expect(fsp.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

function onExclusiveCreate(inject: (file: string) => void) {
  const open = fsp.open.bind(fsp);
  return vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
    if (isStage(args[0]) && exclusive(args[1])) inject(String(args[0]));
    return await open(...args);
  });
}

async function rootLock() {
  const directory = await tempRoot("fs-safe-root-create-denial-");
  configureFsSafeNative({ mode: "off" });
  const lockRoot = await root(directory);
  const target = path.join(directory, "state");
  const lockPath = `${target}.lock`;
  const manager = createFileLockManager(`root-create-denial:${target}`);
  Object.defineProperty(process, "platform", { value: "win32" });
  const options = { lockRoot, payload: () => ({ pid: process.pid }), staleMs: 60_000, timeoutMs: Infinity, retry };
  return { directory, target, lockPath, lockRoot, manager, options };
}

describe("Root exclusive-create denial (synthetic Windows/errno; real files)", () => {
  it("retries a genuine fallback exclusive-open denial and admits only the fresh creator", async () => {
    const { target, lockPath, manager, options } = await rootLock();
    const error = rootDenial(lockPath);
    let attempts = 0;
    onExclusiveCreate(file => {
      if (++attempts === 1) {
        error.path = file;
        throw error;
      }
    });

    const handle = await manager.acquire(target, options);
    try {
      expect(attempts).toBe(2);
      expect(await handle.verifyStillHeld()).toBe(true);
      expect(JSON.parse(await fsp.readFile(lockPath, "utf8"))).toEqual({ pid: process.pid });
    } finally {
      await handle.release();
    }
    expect(manager.heldEntries()).toEqual([]);
    await expect(fsp.lstat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([{ retries: 0, attempts: 1 }, { retries: 2, attempts: 3 }, { retries: 20, attempts: 9 }])(
    "preserves the original denial with $retries caller retries", async ({ retries, attempts }) => {
      const { directory, target, lockPath, manager, options } = await rootLock();
      const error = rootDenial(lockPath);
      const keys = Reflect.ownKeys(error);
      let denied = 0;
      onExclusiveCreate(file => { denied++; error.path = file; throw error; });

      await expect(manager.acquire(target, { ...options, retry: { ...retry, retries } })).rejects.toBe(error);
      expect(denied).toBe(attempts);
      expect(Reflect.ownKeys(error)).toEqual(keys);
      expect(manager.heldEntries()).toEqual([]);
      expect(await fsp.readdir(directory)).toEqual([]);
    },
  );

  it("preserves the denial when the finite deadline expires", async () => {
    const { directory, target, lockPath, manager, options } = await rootLock();
    const error = rootDenial(lockPath);
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now);
    let attempts = 0;
    onExclusiveCreate(file => {
      attempts++;
      error.path = file;
      clock.mockReturnValue(now + 100);
      throw error;
    });
    await expect(manager.acquire(target, { ...options, timeoutMs: 10 })).rejects.toBe(error);
    expect(attempts).toBe(1);
    expect(await fsp.readdir(directory)).toEqual([]);
  });

  it.each(["parent", "other-file", "unpathed", "EACCES", "EIO"])(
    "does not retry an exclusive-open error classified as %s", async (kind) => {
      const { directory, target, lockPath, manager, options } = await rootLock();
      const error = rootDenial(kind === "parent" ? directory : kind === "other-file" ? `${lockPath}.other` : lockPath,
        kind === "EACCES" || kind === "EIO" ? kind : "EPERM");
      if (kind === "unpathed") Reflect.deleteProperty(error, "path");
      let attempts = 0;
      onExclusiveCreate(() => { attempts++; throw error; });
      await expect(manager.acquire(target, options)).rejects.toBe(error);
      expect(attempts).toBe(1);
      expect(manager.heldEntries()).toEqual([]);
    },
  );

  it("shares the eight-denial cap between Root creation and snapshot opens", async () => {
    const { target, lockPath, manager, options } = await rootLock();
    const error = rootDenial(lockPath);
    const foreign = '{"owner":"foreign"}\n';
    const realOpen = fsp.open.bind(fsp);
    let createDenials = 0;
    let readDenials = 0;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (exclusive(args[1]) ? isStage(args[0]) : args[0] === lockPath) {
        if (exclusive(args[1]) && createDenials < 4) {
          if (++createDenials === 4) await fsp.writeFile(lockPath, foreign);
          error.path = String(args[0]);
          throw error;
        }
        if (typeof args[1] === "number" && !(args[1] & fs.constants.O_EXCL)) {
          readDenials += 1;
          error.path = lockPath;
          throw error;
        }
      }
      return await realOpen(...args);
    });
    const shouldReclaim = vi.fn(() => true);
    await expect(manager.acquire(target, { ...options, shouldReclaim })).rejects.toBe(error);
    expect(createDenials).toBe(4);
    expect(readDenials).toBe(5);
    expect(shouldReclaim).not.toHaveBeenCalled();
    expect(manager.heldEntries()).toEqual([]);
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toBe(foreign);
  });

  it("does not accept a fresh wrapper error without exclusive-open provenance", async () => {
    const { target, lockPath, lockRoot, manager, options } = await rootLock();
    const error = rootDenial(lockPath);
    const create = vi.spyOn(lockRoot, "create").mockRejectedValue(error);
    await expect(manager.acquire(target, options)).rejects.toBe(error);
    expect(create).toHaveBeenCalledTimes(1);
    expect(manager.heldEntries()).toEqual([]);
  });

  it("does not reuse a genuine denial receipt on the next attempt", async () => {
    const { target, lockPath, lockRoot, manager, options } = await rootLock();
    const error = rootDenial(lockPath);
    let opens = 0;
    onExclusiveCreate(file => { opens++; error.path = file; throw error; });
    const create = lockRoot.create.bind(lockRoot);
    const wrapper = vi.spyOn(lockRoot, "create")
      .mockImplementationOnce(create)
      .mockRejectedValue(error);
    await expect(manager.acquire(target, options)).rejects.toBe(error);
    expect(wrapper).toHaveBeenCalledTimes(2);
    expect(opens).toBe(1);
    expect(manager.heldEntries()).toEqual([]);
  });

  it("does not reinterpret an ordinary Root open as an exclusive create", async () => {
    const { target, lockPath, lockRoot, manager, options } = await rootLock();
    const error = rootDenial(lockPath);
    const foreign = '{"owner":"foreign"}\n';
    await fsp.writeFile(lockPath, foreign);
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (args[0] === lockPath && typeof args[1] === "number" && !exclusive(args[1])) throw error;
      return await realOpen(...args);
    });
    const create = vi.spyOn(lockRoot, "create").mockImplementation(async () => {
      const opened = await lockRoot.open("state.lock");
      await opened.handle.close();
    });
    await expect(manager.acquire(target, options)).rejects.toBe(error);
    expect(create).toHaveBeenCalledTimes(1);
    expect(manager.heldEntries()).toEqual([]);
    await expect(fsp.readFile(lockPath, "utf8")).resolves.toBe(foreign);
  });

  it("keeps another Root target's exclusive-create failure out of this receipt", async () => {
    const { directory, target, lockPath, lockRoot, manager, options } = await rootLock();
    const error = rootDenial(lockPath);
    const realOpen = fsp.open.bind(fsp);
    const otherPath = path.join(directory, "other.lock");
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (args[0] === otherPath && exclusive(args[1])) throw error;
      return await realOpen(...args);
    });
    const create = lockRoot.create.bind(lockRoot);
    const wrapper = vi.spyOn(lockRoot, "create").mockImplementation(async () => create("other.lock", "other"));
    await expect(manager.acquire(target, options)).rejects.toBe(error);
    expect(wrapper).toHaveBeenCalledTimes(1);
    expect(await fsp.readdir(directory)).toEqual([]);
  });

  it.each(["wrapper", "payload", "toJSON", "parsePayload"] as const)(
    "does not replay a prior acquisition's exclusive-create receipt through %s", async (callback) => {
      const { target, lockPath, lockRoot, manager, options } = await rootLock();
      const error = rootDenial(lockPath);
      const open = onExclusiveCreate(file => { error.path = file; throw error; });
      await expect(manager.acquire(target, { ...options, retry: { ...retry, retries: 0 } })).rejects.toBe(error);
      open.mockRestore();
      const foreign = '{"owner":"foreign"}\n';
      await fsp.writeFile(lockPath, foreign);
      const fail = vi.fn((): never => { throw error; });
      if (callback === "wrapper") vi.spyOn(lockRoot, "create").mockImplementation(fail);
      const shouldReclaim = vi.fn(() => true);
      await expect(manager.acquire(target, {
        ...options,
        payload: callback === "payload" ? fail : () => callback === "toJSON" ? { toJSON: fail } : {},
        parsePayload: callback === "parsePayload" ? fail : JSON.parse,
        shouldReclaim,
      })).rejects.toBe(error);
      expect(fail).toHaveBeenCalledTimes(1);
      expect(shouldReclaim).not.toHaveBeenCalled();
      expect(manager.heldEntries()).toEqual([]);
      await expect(fsp.readFile(lockPath, "utf8")).resolves.toBe(foreign);
    },
  );

  it.each(["write", "stat"])("does not retry a pathed EPERM from a post-create %s failure", async (operation) => {
    const { directory, target, lockPath, manager, options } = await rootLock();
    const error = rootDenial(lockPath);
    const realOpen = fsp.open.bind(fsp);
    let attempts = 0;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (isStage(args[0]) && exclusive(args[1])) {
        attempts += 1;
        if (operation === "write") vi.spyOn(handle, "write").mockRejectedValue(error);
        else {
          const realStat = fs.fstatSync.bind(fs);
          vi.spyOn(fs, "fstatSync").mockImplementation((fd, options) => {
            if (fd === handle.fd && options?.bigint) throw error;
            return realStat(fd, options);
          });
        }
      }
      return handle;
    });
    await expect(manager.acquire(target, options)).rejects.toBe(error);
    expect(attempts).toBe(1);
    expect(manager.heldEntries()).toEqual([]);
    // A failed first exact stat provides no cleanup authority over the pathname.
    const remaining = await fsp.readdir(directory);
    expect(remaining).toHaveLength(operation === "stat" ? 1 : 0);
    if (operation === "stat") {
      expect(isStage(remaining[0])).toBe(true);
      expect(await fsp.readFile(path.join(directory, remaining[0]!), "utf8")).toBe("");
    }
  });
});

for (const kind of ["raw-async", "raw-sync", "root-async", "root-sync"] as const) {
  it.each(["once", "persistent", "foreign-path"])(`${kind} keeps staging-open denial provenance (%s)`, async scenario => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-stage-denial-");
    const target = path.join(directory, "state");
    const lockRoot = kind.startsWith("root") ? await root(directory) : undefined;
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.spyOn(timing, "sleep").mockResolvedValue();
    vi.spyOn(timing, "sleepSync").mockImplementation(() => {});
    const failure = Object.assign(new Error("stage open denied"), { code: "EPERM", path: "" });
    let attempts = 0;
    const deny = (candidate: unknown) => {
      if (!isStage(candidate)) return;
      attempts++;
      if (scenario === "once" && attempts > 1) return;
      failure.path = scenario === "foreign-path" ? directory : candidate;
      throw failure;
    };
    const open = fsp.open, openSync = fs.openSync;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => { deny(args[0]); return await Reflect.apply(open, fsp, args); });
    vi.spyOn(fs, "openSync").mockImplementation((...args) => { deny(args[0]); return Reflect.apply(openSync, fs, args); });
    const options = { lockRoot, payload: () => ({ owner: "creator" }), timeoutMs: Infinity, retry: { retries: 20, minTimeout: 0, maxTimeout: 0 } };
    const acquire = async () => kind.endsWith("async") ? await acquireFileLock(target, options) : acquireFileLockSync(target, options);
    if (scenario === "once") {
      const owner = await acquire();
      try { expect(await owner.verifyStillHeld()).toBe(true); }
      finally { await owner.release(); }
      expect(attempts).toBe(2);
    } else {
      await expect(acquire()).rejects.toBe(failure);
      expect(attempts).toBe(scenario === "persistent" ? 9 : 1);
    }
    expect(await fsp.readdir(directory)).toEqual([]);
  });
}

it.runIf(process.platform !== "win32").each(["open", "foreign-path", "setup", "write"])(
  "attributes only a native Windows staging open denial (%s)", async phase => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-native-stage-denial-");
    const target = path.join(directory, "state.lock");
    const guard = await createAsyncDirectoryGuard(directory, { bigint: true });
    const parent = fs.openSync(directory, fs.constants.O_RDONLY);
    const failure = Object.assign(new Error("native EPERM"), { code: "EPERM" }) as NodeJS.ErrnoException;
    if (phase === "foreign-path") failure.path = path.join(directory, "other");
    let openedPath = "";
    const binding = {
      get closeOwnedFd() { if (phase === "setup") throw failure; return fs.closeSync; },
      openBeneath(_parent: number, relative: string) {
        openedPath = path.join(directory, relative);
        if (phase !== "write") throw failure;
        return { fd: fs.openSync(openedPath, "wx", 0o600) };
      },
    } as unknown as NativeBinding;
    if (phase === "write") vi.spyOn(fs, "write").mockImplementation(() => { throw failure; });
    Object.defineProperty(process, "platform", { value: "win32" });
    const observation = fileObservation();
    try {
      await expect(observation.run(() => writeSidecarAtParent({
        rootPath: directory, relativeParentPath: "", basename: "state.lock", mkdir: false, mode: 0o600,
        input: { kind: "buffer", data: "owner", sidecar: true },
      }, guard, { fd: parent, binding }))).rejects.toBe(failure);
      expect(observation.has(failure, `sidecar-create-denial:${target}`)).toBe(phase === "open");
      expect(failure.path).toBe(phase === "open" ? openedPath : phase === "foreign-path" ? path.join(directory, "other") : undefined);
      if (phase === "setup") expect(openedPath).toBe("");
    } finally { fs.closeSync(parent); }
  },
);
