import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireFileLock, acquireFileLockSync } from "../src/file-lock.js";
import { root } from "../src/root.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { __loadBundledNativeForTest, __resetNativeLoaderForTest, __setNativeLoaderForTest } from "../src/native.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const kinds = ["raw-async", "raw-sync", "root-async", "root-sync"] as const;
let native: ReturnType<typeof __loadBundledNativeForTest>;
try { native = __loadBundledNativeForTest(); } catch { /* Optional in JS-only lanes. */ }
type Kind = typeof kinds[number];
afterEach(() => {
  vi.restoreAllMocks();
  __setFsSafeTestHooksForTest(undefined);
  __resetNativeLoaderForTest();
  configureFsSafeNative({ mode: "auto" });
});

async function acquire(target: string, kind: Kind) {
  const options = {
    payload: () => ({ pid: process.pid, owner: "complete" }),
    timeoutMs: 0, retry: { retries: 0 }, staleMs: Infinity, managerKey: target,
    ...(kind.startsWith("root") ? { lockRoot: await root(path.dirname(target)) } : {}),
  };
  return kind.endsWith("async") ? await acquireFileLock(target, options) : acquireFileLockSync(target, options);
}

// An NFS client removes the name of a file that is still open by renaming it to a hidden `.nfs*` entry, which keeps
// counting as a link until the last descriptor closes.
function deferUnlinksLikeNfs(): void {
  let placeholders = 0;
  const unlink = fs.unlinkSync;
  const close = fs.closeSync;
  const open = fs.openSync;
  const asyncOpen = promises.open;
  const descriptors = new Map<number, string>();
  const hidden = new Map<string, string>();
  const remember = (fd: number, name: fs.PathLike) => {
    const filename = String(name);
    if (path.basename(filename).startsWith(".fs-safe-lock-")) descriptors.set(fd, filename);
  };
  const closed = (fd: number) => {
    const name = descriptors.get(fd);
    descriptors.delete(fd);
    if (name && ![...descriptors.values()].includes(name)) {
      const deferred = hidden.get(name);
      if (deferred) { unlink(deferred); hidden.delete(name); }
    }
  };
  vi.spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof open>) => {
    const fd = open(...args); remember(fd, args[0]); return fd;
  }) as typeof open);
  vi.spyOn(fs, "closeSync").mockImplementation(fd => { close(fd); closed(fd); });
  vi.spyOn(promises, "open").mockImplementation(async (...args) => {
    const handle = await asyncOpen(...args);
    const fd = handle.fd;
    remember(fd, args[0]);
    const closeHandle = handle.close.bind(handle);
    handle.close = async () => { await closeHandle(); closed(fd); };
    return handle;
  });
  vi.spyOn(fs, "unlinkSync").mockImplementation((target: fs.PathLike) => {
    const name = String(target);
    if (![...descriptors.values()].includes(name)) return unlink(target);
    const deferred = path.join(path.dirname(name), `.nfs${String(++placeholders).padStart(24, "0")}`);
    fs.renameSync(name, deferred);
    hidden.set(name, deferred);
  });
}

it.each(kinds)("%s publishes a sidecar lock on NFS, where unlinking an open stage leaves a link behind", async kind => {
  configureFsSafeNative({ mode: "off" });
  const target = path.join(await tempRoot("fs-safe-nfs-publish-"), "state"), lockPath = `${target}.lock`;
  __setFsSafeTestHooksForTest({ sidecarPublicationFilesystemType: () => 0x6969n });
  deferUnlinksLikeNfs();
  const lock = await acquire(target, kind);
  try {
    expect(JSON.parse(await promises.readFile(lockPath, "utf8"))).toEqual({ pid: process.pid, owner: "complete" });
    expect(fs.statSync(lockPath).nlink).toBe(1);
    expect(await promises.readdir(path.dirname(target))).toEqual(["state.lock"]);
  } finally { await lock.release(); }
  expect(await promises.readdir(path.dirname(target))).toEqual([]);
});

it.each(kinds)("%s keeps link publication on other filesystems", async kind => {
  configureFsSafeNative({ mode: "off" });
  const target = path.join(await tempRoot("fs-safe-local-publish-"), "state"), lockPath = `${target}.lock`;
  __setFsSafeTestHooksForTest({ sidecarPublicationFilesystemType: () => 0xef53n });
  const link = vi.spyOn(fs, "linkSync");
  const lock = await acquire(target, kind);
  try {
    expect(link).toHaveBeenCalled();
    expect(fs.statSync(lockPath).nlink).toBe(1);
  } finally { await lock.release(); }
});

it.each(kinds)("%s preserves link publication when filesystem detection fails", async kind => {
  configureFsSafeNative({ mode: "off" });
  const target = path.join(await tempRoot("fs-safe-nfs-probe-error-"), "state");
  __setFsSafeTestHooksForTest({ sidecarPublicationFilesystemType: () => { throw new Error("statfs unavailable"); } });
  const link = vi.spyOn(fs, "linkSync");
  const lock = await acquire(target, kind);
  try { expect(link).toHaveBeenCalledOnce(); }
  finally { await lock.release(); }
});

it.skipIf(!native).each(kinds)("%s uses exclusive creation when native rename is unsupported on NFS", async kind => {
  configureFsSafeNative({ mode: "require" });
  const link = vi.fn(() => { throw new Error("NFS must not link an open stage"); });
  __setNativeLoaderForTest(() => ({ ...native,
    renameNoReplace() { throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" }); },
    linkBeneath: link,
  }));
  __setFsSafeTestHooksForTest({ sidecarPublicationFilesystemType: () => 0x6969n });
  const directory = await tempRoot("fs-safe-nfs-native-");
  const target = path.join(directory, "state");
  const lock = await acquire(target, kind);
  try {
    expect(link).not.toHaveBeenCalled();
    expect(fs.statSync(`${target}.lock`, { bigint: true }).nlink).toBe(1n);
    expect(JSON.parse(fs.readFileSync(`${target}.lock`, "utf8")).owner).toBe("complete");
    expect(await promises.readdir(directory)).toEqual(["state.lock"]);
  } finally { await lock.release(); }
});

it.skipIf(!native).each(kinds)("%s does not probe filesystems after successful native rename", async kind => {
  configureFsSafeNative({ mode: "require" });
  __setNativeLoaderForTest(() => native!);
  const observe = vi.fn(() => 0x6969n), statfs = vi.spyOn(fs, "statfsSync");
  __setFsSafeTestHooksForTest({ sidecarPublicationFilesystemType: observe });
  const target = path.join(await tempRoot("fs-safe-nfs-native-rename-"), "state");
  const lock = await acquire(target, kind);
  try {
    expect(observe).not.toHaveBeenCalled();
    expect(statfs).not.toHaveBeenCalled();
  } finally { await lock.release(); }
});

const partialRecords = [
  { label: "empty", raw: "" },
  { label: "JSON prefix", raw: '{"owner":\0\0' },
  { label: "unfinished token", raw: '{"owner":"complete"}\n\0' },
];
it.each(kinds.flatMap(kind => partialRecords.map(record => ({ kind, ...record }))))(
  "$kind never reclaims an incomplete NFS owner ($label)", async ({ kind, raw }) => {
  configureFsSafeNative({ mode: "off" });
  const directory = await tempRoot("fs-safe-nfs-partial-");
  const target = path.join(directory, "state"), final = `${target}.lock`;
  fs.writeFileSync(final, raw, { flag: "wx", mode: 0o600 });
  fs.utimesSync(final, 1, 1);
  __setFsSafeTestHooksForTest({ sidecarPublicationFilesystemType: () => 0x6969n });
  const parsePayload = vi.fn(() => ({ owner: "apparently dead" }));
  const shouldRemoveStaleLock = vi.fn(() => true);
  const options = {
    ...(kind.startsWith("root") ? { lockRoot: await root(directory) } : {}),
    payload: () => ({ owner: "contender" }),
    managerKey: target, timeoutMs: 0, retry: { retries: 0 }, staleMs: 0,
    staleRecovery: "remove-if-unchanged" as const, shouldReclaim: () => true,
    parsePayload, shouldRemoveStaleLock,
  };
  const attempt = async () => kind.endsWith("async") ? await acquireFileLock(target, options) : acquireFileLockSync(target, options);
  await expect(attempt()).rejects.toMatchObject({ code: "file_lock_stale" });
  expect(parsePayload).not.toHaveBeenCalled();
  expect(shouldRemoveStaleLock).not.toHaveBeenCalled();
  expect(fs.readFileSync(final, "utf8")).toBe(raw);
});
