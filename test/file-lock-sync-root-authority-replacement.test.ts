import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireFileLockSync } from "../src/file-lock.js";
import { readFileLockSyncRootSnapshot } from "../src/file-lock-sync-root-io.js";
import { fileLockSyncRootGuardExists } from "../src/file-lock-sync-root-mutation.js";
import {
  admitFileLockSyncRootPath,
  captureFileLockSyncRootAuthority,
} from "../src/file-lock-sync-root.js";
import { serializeSidecarLockPayload } from "../src/sidecar-lock-reclaim.js";
import { root } from "../src/root.js";
import { pathForWindowsFilesystem } from "../src/windows-path-alias.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const immediate = { timeoutMs: 0, retry: { retries: 0 } } as const;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function directoryReplacement(
  original: string,
  moved: string,
  observed: string,
  observedPath: string,
  linkName?: string,
) {
  let armed = false;
  let observations = 0;
  let observation: { mockRestore(): void } | undefined;
  let observedCreated = false;
  let originalMoved = false;
  let replacementCreated = false;
  let linkCreated = false;
  return {
    prepare() {
      if (process.platform !== "win32") return;
      // Windows pins the directory with the owned sidecar fd; change only its observed identity.
      fs.mkdirSync(observed);
      observedCreated = true;
      const originalIdentity = fs.lstatSync(original, { bigint: true });
      const replacementIdentity = fs.lstatSync(observed, { bigint: true });
      expect([replacementIdentity.dev, replacementIdentity.ino])
        .not.toEqual([originalIdentity.dev, originalIdentity.ino]);
      const lstat = fs.lstatSync.bind(fs);
      observation = vi.spyOn(fs, "lstatSync").mockImplementation(
        ((...args: Parameters<typeof fs.lstatSync>) => {
          if (armed && args[1]?.bigint === true && String(args[0]) === pathForWindowsFilesystem(observedPath)) {
            observations += 1;
            return replacementIdentity;
          }
          return lstat(...args);
        }) as typeof fs.lstatSync,
      );
    },
    replace() {
      if (process.platform === "win32") {
        armed = true;
        return;
      }
      fs.renameSync(original, moved);
      originalMoved = true;
      fs.mkdirSync(original);
      replacementCreated = true;
      if (linkName) {
        fs.linkSync(path.join(moved, linkName), path.join(original, linkName));
        linkCreated = true;
      }
    },
    expectMismatch(operation: () => unknown) {
      const before = observations;
      expect(operation).toThrow(expect.objectContaining({ code: "path-mismatch" }));
      if (process.platform === "win32") expect(observations).toBeGreaterThan(before);
    },
    get linkedReplacement() { return originalMoved && replacementCreated && linkCreated; },
    restore() {
      armed = false;
      observation?.mockRestore();
      if (observedCreated && fs.existsSync(observed)) fs.rmdirSync(observed);
      if (linkCreated && linkName && fs.existsSync(path.join(original, linkName))) {
        fs.unlinkSync(path.join(original, linkName));
      }
      if (replacementCreated && fs.existsSync(original)) fs.rmdirSync(original);
      if (originalMoved && fs.existsSync(moved) && !fs.existsSync(original)) fs.renameSync(moved, original);
    },
  };
}

describe("synchronous Root-backed file-lock replacement authority", () => {
  it("rejects Root replacement before reentrant reuse, verification, and release", async () => {
    const directory = await tempRoot("fs-safe-sync-root-replaced-");
    const original = path.join(directory, "root");
    const moved = path.join(directory, "moved");
    const observedReplacement = path.join(directory, "observed-replacement");
    fs.mkdirSync(original);
    const lockRoot = await root(original);
    const payload = vi.fn(() => ({ owner: "test" }));
    const options = {
      ...immediate,
      lockRoot,
      payload,
      reentrantOwner: "operation",
    };
    const lock = acquireFileLockSync(path.join(original, "state.json"), options);
    let reentrant: ReturnType<typeof acquireFileLockSync> | undefined;
    const replacement = directoryReplacement(original, moved, observedReplacement, lockRoot.rootReal);
    try {
      const reused = acquireFileLockSync(path.join(original, "state.json"), options);
      reentrant = reused;
      const sidecarBytes = fs.readFileSync(lock.lockPath);
      const sidecarIdentity = fs.lstatSync(lock.lockPath, { bigint: true });
      replacement.prepare();
      replacement.replace();
      payload.mockClear();
      replacement.expectMismatch(() => acquireFileLockSync(path.join(original, "state.json"), options));
      expect(payload).not.toHaveBeenCalled();
      replacement.expectMismatch(() => lock.verifyStillHeld());
      replacement.expectMismatch(() => reused.release());
      replacement.expectMismatch(() => lock.release());
      if (process.platform === "win32") {
        expect(fs.readFileSync(lock.lockPath)).toEqual(sidecarBytes);
        const currentIdentity = fs.lstatSync(lock.lockPath, { bigint: true });
        expect([currentIdentity.dev, currentIdentity.ino])
          .toEqual([sidecarIdentity.dev, sidecarIdentity.ino]);
      } else {
        expect(fs.existsSync(path.join(moved, "state.json.lock"))).toBe(true);
        expect(fs.existsSync(path.join(original, "state.json.lock"))).toBe(false);
      }
    } finally {
      replacement.restore();
      try {
        reentrant?.release();
      } finally {
        lock.release();
      }
    }
  });

  async function replaceParent() {
    const directory = await tempRoot("fs-safe-sync-root-parent-replaced-");
    const parent = path.join(directory, "locks");
    const movedParent = path.join(directory, "moved-locks");
    fs.mkdirSync(parent);
    const lockPath = path.join(parent, "state.lock");
    const lockRoot = await root(directory, { hardlinks: "allow" });
    const replacement = directoryReplacement(parent, movedParent, path.join(directory, "observed-parent"), parent, "state.lock");
    const payload = vi.fn(() => ({ owner: "test" }));
    return { target: path.join(directory, "state.json"), options: { lockPath, lockRoot, payload }, replacement, movedParent };
  }

  it("rejects the same lock inode reached through a replacement parent", async () => {
    const { target, options, replacement, movedParent } = await replaceParent();
    const lock = acquireFileLockSync(target, options);
    const { lockPath, payload } = options;
    try {
      const sidecarBytes = fs.readFileSync(lockPath);
      const sidecarIdentity = fs.lstatSync(lockPath, { bigint: true });
      replacement.prepare();
      replacement.replace();
      replacement.expectMismatch(() => lock.verifyStillHeld());
      replacement.expectMismatch(() => lock.release());
      expect(payload).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(lockPath)).toEqual(sidecarBytes);
      const currentIdentity = fs.lstatSync(lockPath, { bigint: true });
      expect([currentIdentity.dev, currentIdentity.ino])
        .toEqual([sidecarIdentity.dev, sidecarIdentity.ino]);
      if (process.platform !== "win32") {
        expect(fs.existsSync(path.join(movedParent, "state.lock"))).toBe(true);
      }
    } finally {
      replacement.restore();
      lock.release();
    }
  });

  it("revalidates the retained parent after a verification parser callback", async () => {
    const { target, options, replacement } = await replaceParent();
    const { lockPath, payload } = options;
    const parsePayload = vi.fn((raw: string) => {
      // Arm only after the first snapshot so the post-parser identity fence rejects it.
      replacement.replace();
      return JSON.parse(raw) as unknown;
    });
    const lock = acquireFileLockSync(target, { ...options, parsePayload });
    try {
      const sidecarBytes = fs.readFileSync(lockPath);
      const sidecarIdentity = fs.lstatSync(lockPath, { bigint: true });
      replacement.prepare();
      replacement.expectMismatch(() => lock.verifyStillHeld());
      expect(parsePayload).toHaveBeenCalledTimes(1);
      expect(payload).toHaveBeenCalledTimes(1);
      if (process.platform !== "win32") expect(replacement.linkedReplacement).toBe(true);
      expect(fs.readFileSync(lockPath)).toEqual(sidecarBytes);
      const currentIdentity = fs.lstatSync(lockPath, { bigint: true });
      expect([currentIdentity.dev, currentIdentity.ino])
        .toEqual([sidecarIdentity.dev, sidecarIdentity.ino]);
    } finally {
      replacement.restore();
      lock.release();
    }
  });
});

describe("synchronous Root-backed fresh inspection identity", () => {
  it("does not derive creator authority from token-shaped disk bytes", async () => {
    const directory = await tempRoot("fs-safe-sync-root-disk-token-");
    const lockPath = path.join(directory, "state.lock");
    const serialized = serializeSidecarLockPayload({ owner: "untrusted-disk" });
    fs.writeFileSync(lockPath, serialized.raw);
    const rootPath = await admit(directory, lockPath);
    const observed = readFileLockSyncRootSnapshot(rootPath);
    expect(serialized.raw).toContain(serialized.ownershipToken);
    expect(observed?.snapshot.raw).toBe(serialized.raw);
    expect(observed?.snapshot.payload).toBeNull();
    expect(observed?.snapshot).not.toHaveProperty("ownershipToken");
  });

  async function freshRoot() {
    const directory = await tempRoot("fs-safe-sync-root-fresh-");
    const original = path.join(directory, "root");
    const moved = path.join(directory, "moved");
    fs.mkdirSync(original);
    const swap = () => {
      fs.renameSync(original, moved);
      fs.mkdirSync(original);
    };
    return { original, moved, swap };
  }

  async function admit(original: string, pathname: string) {
    const authority = captureFileLockSyncRootAuthority(await root(original));
    return admitFileLockSyncRootPath(authority, pathname);
  }

  it("rejects a replaced Root before opening a fresh sidecar snapshot", async () => {
    const { original, moved, swap } = await freshRoot();
    const lockPath = path.join(original, "state.lock");
    fs.writeFileSync(lockPath, "original");
    const rootPath = await admit(original, lockPath);
    swap();
    fs.writeFileSync(lockPath, "replacement");
    const open = vi.spyOn(fs, "openSync");
    expect(() => readFileLockSyncRootSnapshot(rootPath)).toThrow(expect.objectContaining({ code: "path-mismatch" }));
    expect(open).not.toHaveBeenCalled();
    expect(fs.readFileSync(lockPath, "utf8")).toBe("replacement");
    expect(fs.readFileSync(path.join(moved, "state.lock"), "utf8")).toBe("original");
  });

  it("rechecks captured Root identity when a fresh snapshot open goes missing", async () => {
    const { original, moved, swap } = await freshRoot();
    const lockPath = path.join(original, "state.lock");
    fs.writeFileSync(lockPath, "{}");
    const rootPath = await admit(original, lockPath);
    const missing = Object.assign(new Error("snapshot disappeared"), { code: "ENOENT", path: lockPath });
    const open = vi.spyOn(fs, "openSync").mockImplementation(() => {
      swap();
      throw missing;
    });
    expect(() => readFileLockSyncRootSnapshot(rootPath)).toThrow(expect.objectContaining({ code: "path-mismatch" }));
    expect(open).toHaveBeenCalledOnce();
    open.mockRestore();
    expect(fs.readFileSync(path.join(moved, "state.lock"), "utf8")).toBe("{}");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("rechecks captured Root identity before directoryExists returns", async () => {
    const { original, moved, swap } = await freshRoot();
    const guardPath = path.join(original, "state.lock.reclaim");
    fs.mkdirSync(guardPath);
    const rootPath = await admit(original, guardPath);
    const actualLstat = fs.lstatSync.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "lstatSync").mockImplementation((pathname, options) => {
      if (!swapped && String(pathname) === guardPath) {
        swap();
        fs.mkdirSync(guardPath);
        swapped = true;
      }
      return actualLstat(pathname, options as never);
    });
    expect(() => fileLockSyncRootGuardExists(rootPath)).toThrow(expect.objectContaining({ code: "path-mismatch" }));
    expect(swapped).toBe(true);
    expect(fs.statSync(guardPath).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(moved, "state.lock.reclaim")).isDirectory()).toBe(true);
  });
});

it("preserves a replacement that replays the complete creator token and payload", async () => {
  const directory = await tempRoot("fs-safe-sync-root-replayed-token-");
  const lockRoot = await root(directory);
  const target = path.join(directory, "state");
  const lockPath = path.join(directory, "state.lock");
  const displaced = path.join(directory, "original.lock");
  const held = acquireFileLockSync(target, { lockRoot, lockPath, payload: () => ({ owner: "original" }) });
  const raw = fs.readFileSync(lockPath, "utf8");
  fs.renameSync(lockPath, displaced);
  fs.writeFileSync(lockPath, raw, { flag: "wx" });
  try {
    expect(held.verifyStillHeld()).toBe(false);
    expect(() => held.release()).toThrow(expect.objectContaining({ code: "path-mismatch" }));
    expect(fs.readFileSync(lockPath, "utf8")).toBe(raw);
    expect(fs.readFileSync(displaced, "utf8")).toBe(raw);
  } finally {
    fs.unlinkSync(lockPath);
    fs.renameSync(displaced, lockPath);
    held.release();
  }
});
