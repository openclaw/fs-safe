import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireFileLock, acquireFileLockSync } from "../src/file-lock.js";
import { root } from "../src/root.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { __resetNativeLoaderForTest } from "../src/native.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const kinds = ["raw-async", "raw-sync", "root-async", "root-sync"] as const;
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
function deferUnlinksLikeNfs(lockPath: string): void {
  let placeholders = 0;
  const unlink = fs.unlinkSync;
  vi.spyOn(fs, "unlinkSync").mockImplementation((target: fs.PathLike) => {
    const name = String(target);
    if (name === lockPath) return unlink(target);
    fs.renameSync(name, path.join(path.dirname(name), `.nfs${String(++placeholders).padStart(24, "0")}`));
  });
}

it.each(kinds)("%s publishes a sidecar lock on NFS, where unlinking an open stage leaves a link behind", async kind => {
  configureFsSafeNative({ mode: "off" });
  const target = path.join(await tempRoot("fs-safe-nfs-publish-"), "state"), lockPath = `${target}.lock`;
  __setFsSafeTestHooksForTest({ sidecarPublicationFilesystemType: () => 0x6969n });
  deferUnlinksLikeNfs(lockPath);
  const lock = await acquire(target, kind);
  try {
    expect(JSON.parse(await promises.readFile(lockPath, "utf8"))).toEqual({ pid: process.pid, owner: "complete" });
    expect(fs.statSync(lockPath).nlink).toBe(1);
    expect((await promises.readdir(path.dirname(target))).filter(name => !name.startsWith(".nfs"))).toEqual(["state.lock"]);
  } finally { await lock.release(); }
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
