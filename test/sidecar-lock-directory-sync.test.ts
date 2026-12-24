import { routeDarwinFlushToNode } from "./helpers/darwin-flush.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireFileLock, acquireFileLockSync, createFileLockManager } from "../src/file-lock.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { root } from "../src/root.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => { __setFsSafeTestHooksForTest(undefined); vi.restoreAllMocks(); configureFsSafeNative({ mode: "auto" }); });
const kinds = ["raw-async", "raw-sync", "root-async", "root-sync"] as const;

it.runIf(process.platform !== "win32").each(kinds.flatMap(kind => ["EACCES", "EINVAL", "ENOTSUP", "EIO"].map(code => ({ kind, code }))))(
  "$kind tolerates only optional directory persistence errors ($code)", async ({ kind, code }) => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-directory-sync-");
    const target = path.join(directory, "state"), final = `${target}.lock`;
    const options = { payload: () => ({ owner: "complete" }), ...(kind.startsWith("root") ? { lockRoot: await root(directory) } : {}) };
    const failure = Object.assign(new Error("directory persistence unavailable"), { code });
    const open = fs.openSync, sync = fs.fsyncSync;
    let injected = false;
    vi.spyOn(fs, "openSync").mockImplementation((...args) => {
      if (code === "EACCES" && args[0] === directory) { injected = true; throw failure; }
      return Reflect.apply(open, fs, args);
    });
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (code !== "EACCES" && fs.fstatSync(fd).isDirectory()) { injected = true; throw failure; }
      sync(fd);
    });
    const acquire = async () => kind.endsWith("async") ? await acquireFileLock(target, options) : acquireFileLockSync(target, options);
    if (code === "EIO") {
      if (kind === "root-async") {
        await expect(acquire()).rejects.toMatchObject({ name: "FsSafeError", code: "invalid-path", cause: failure });
      } else {
        await expect(acquire()).rejects.toBe(failure);
      }
      expect(fs.existsSync(final)).toBe(false);
    } else {
      const owner = await acquire();
      try { expect(JSON.parse(fs.readFileSync(final, "utf8"))).toEqual({ owner: "complete" }); }
      finally { await owner.release(); }
    }
    expect(injected).toBe(true);
  },
);

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)("locks a real write/search-only directory", async () => {
  configureFsSafeNative({ mode: "off" });
  const directory = await tempRoot("fs-safe-search-only-lock-");
  const target = path.join(directory, "state");
  fs.chmodSync(directory, 0o300);
  try {
    const owner = await acquireFileLock(target, { payload: () => ({ owner: "complete" }) });
    try { expect(JSON.parse(fs.readFileSync(`${target}.lock`, "utf8"))).toEqual({ owner: "complete" }); }
    finally { await owner.release(); }
  } finally { fs.chmodSync(directory, 0o700); }
});

it.each([false, true])("keeps admission private until stage sync settles (Root=%s)", async rooted => {
  const directory = await tempRoot("fs-safe-lock-pending-");
  const target = path.join(directory, "state");
  const manager = createFileLockManager(target);
  const options = {
    payload: () => ({ owner: "first" }), reentrantOwner: "same", retry: { retries: 0 },
    lockRoot: rooted ? await root(directory) : undefined,
  };
  const pending = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const flush = fs.fsync;
  routeDarwinFlushToNode();
  vi.spyOn(fs, "fsync").mockImplementationOnce((fd, done) => {
    pending.resolve(fd);
    void release.promise.then(() => flush(fd, done));
  });
  const first = manager.acquire(target, options);
  const fd = await Promise.race([pending.promise, first.then(() => { throw new Error("returned before sync"); })]);
  try {
    expect(manager.heldEntries()).toEqual([]);
    expect(fs.existsSync(target + ".lock")).toBe(false);
    await expect(manager.acquire(target, options)).rejects.toMatchObject({ code: "file_lock_timeout" });
    const winner = acquireFileLockSync(target, { ...options, payload: () => ({ owner: "winner" }) });
    try {
      expect(fs.fstatSync(fd).isFile()).toBe(true);
      release.resolve();
      await expect(first).rejects.toMatchObject({ code: "file_lock_timeout" });
      expect(JSON.parse(fs.readFileSync(winner.lockPath, "utf8"))).toEqual({ owner: "winner" });
      expect(fs.readdirSync(directory)).toEqual(["state.lock"]);
    } finally { winner.release(); }
  } finally {
    release.resolve();
    await first.catch(() => undefined);
    await manager.drain();
  }
});

it.each([false, true])("finishes persistence synchronously once the lock is visible (exclusive=%s)", async exclusive => {
  configureFsSafeNative({ mode: "off" });
  const target = path.join(await tempRoot("fs-safe-lock-order-"), "state");
  const final = target + ".lock";
  if (exclusive) vi.spyOn(fs, "linkSync").mockImplementation(() => {
    throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
  });
  const events: string[] = [];
  const flush = fs.fsync, sync = fs.fsyncSync;
  vi.spyOn(fs, "fsync").mockImplementation((fd, done) => flush(fd, error => {
    events.push(fs.existsSync(final) ? "visible async" : "private async");
    done(error);
  }));
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    const kind = fs.fstatSync(fd).isDirectory() ? "directory" : "file";
    events.push(fs.existsSync(final) ? kind : "private sync");
    sync(fd);
  });
  const owner = await acquireFileLock(target, { payload: () => ({}) });
  try {
    expect(events).toEqual(["private async", ...(exclusive ? ["file"] : []),
      ...(process.platform === "win32" ? [] : ["directory"])]);
  } finally { await owner.release(); }
});

it.runIf(process.platform !== "win32").each([false, true])(
  "leaves a successor alone when directory sync fails (Root=%s)", async rooted => {
    configureFsSafeNative({ mode: "off" });
    const directory = await tempRoot("fs-safe-lock-successor-");
    const target = path.join(directory, "state"), final = target + ".lock";
    const failure = Object.assign(new Error("directory flush failed"), { code: "EIO" });
    const sync = fs.fsyncSync;
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (!fs.fstatSync(fd).isDirectory()) return sync(fd);
      fs.unlinkSync(final);
      fs.writeFileSync(final, "successor", { flag: "wx" });
      throw failure;
    });
    const operation = acquireFileLock(target, { payload: () => ({}), lockRoot: rooted ? await root(directory) : undefined });
    if (rooted) await expect(operation).rejects.toMatchObject({ cause: failure });
    else await expect(operation).rejects.toBe(failure);
    expect(fs.readFileSync(final, "utf8")).toBe("successor");
  },
);

it.each([false, true])("cleans up after admission is reset during stage sync (Root=%s)", async rooted => {
  const directory = await tempRoot("fs-safe-lock-reset-");
  const target = path.join(directory, "state");
  const manager = createFileLockManager(target);
  const publish = vi.fn();
  __setFsSafeTestHooksForTest({ beforeSidecarLockPublish: publish });
  const flush = fs.fsync;
  routeDarwinFlushToNode();
  vi.spyOn(fs, "fsync").mockImplementationOnce((fd, done) => flush(fd, error => {
    manager.reset();
    done(error);
  }));
  await expect(manager.acquire(target, {
    payload: () => ({}), lockRoot: rooted ? await root(directory) : undefined, retry: { retries: 0 },
  })).rejects.toMatchObject({ code: "file_lock_timeout" });
  expect(publish).not.toHaveBeenCalled();
  expect(manager.heldEntries()).toEqual([]);
  expect(fs.readdirSync(directory)).toEqual([]);
});

it.each([false, true])("exits during the async flush without publishing a lock (Root=%s)", async rooted => {
  const directory = await tempRoot("fs-safe-lock-exit-");
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import path from "node:path";
    import { acquireFileLock } from "@openclaw/fs-safe/file-lock";
    import { root } from "@openclaw/fs-safe/root";
    const dir = process.argv[1];
    if (process.platform === "darwin") {
      const { getNativeBinding } = await import("./dist/native.js");
      const binding = getNativeBinding();
      if (binding?.flushDarwin) binding.flushDarwin = () => new Promise(() => setImmediate(() => process.exit(0)));
    }
    fs.fsync = () => setImmediate(() => process.exit(0));
    await acquireFileLock(path.join(dir, "state"), {
      payload: () => ({}), lockRoot: ${rooted} ? await root(dir) : undefined,
    });
    throw new Error("expected an asynchronous stage flush");
  `, directory], { cwd: new URL("..", import.meta.url), timeout: 10000 });
  expect(fs.readdirSync(directory)).toEqual([expect.stringMatching(/^\.fs-safe-lock-.*\.tmp$/)]);
});

it.runIf(process.platform === "darwin").each(kinds)("orders native barriers around %s publication", async kind => {
  const { getNativeBinding } = await import("../src/native.js");
  const binding = getNativeBinding();
  if (!binding?.flushDarwinSync || !binding.flushDarwin) return;
  const directory = await tempRoot("fs-safe-barriers-");
  const target = path.join(directory, "state");
  const events: unknown[] = [];
  const record = (async: boolean, fd: number, full: boolean) => {
    events.push([async, fs.fstatSync(fd).isDirectory(), fs.existsSync(target + ".lock"), full]);
    return true;
  };
  vi.spyOn(binding, "flushDarwinSync").mockImplementation((fd, full) => record(false, fd, full));
  vi.spyOn(binding, "flushDarwin").mockImplementation(async (fd, full) => record(true, fd, full));
  const options = { payload: () => ({}), lockRoot: kind.startsWith("root") ? await root(directory) : undefined };
  const async = kind.endsWith("async");
  const owner = async ? await acquireFileLock(target, options) : acquireFileLockSync(target, options);
  try { expect(events).toEqual([[async, false, false, false], [false, true, true, false]]); }
  finally { await owner.release(); }
});

it.runIf(process.platform === "darwin").each(["EPERM", "plain"])(
  "propagates a failed full lock file flush after %s directory sync", async outcome => {
    const { getNativeBinding } = await import("../src/native.js");
    const binding = getNativeBinding();
    if (!binding?.flushDarwinSync) return;
    const directory = await tempRoot("fs-safe-lock-fallback-");
    const failure = Object.assign(new Error("full flush failed"), { code: "EIO" });
    const calls: boolean[] = [];
    vi.spyOn(binding, "flushDarwinSync").mockImplementation((fd, full) => {
      calls.push(full);
      if (full) throw failure;
      if (fs.fstatSync(fd).isFile()) return true;
      if (outcome === "EPERM") throw Object.assign(new Error("denied"), { code: outcome });
      return false;
    });
    expect(() => acquireFileLockSync(path.join(directory, "state"), { payload: () => ({}) })).toThrow(failure);
    expect(calls).toEqual([false, false, true]);
    expect(fs.readdirSync(directory)).toEqual([]);
  },
);
