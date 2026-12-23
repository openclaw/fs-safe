import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __setNativeLoaderForTest, __resetNativeLoaderForTest, type NativeBinding } from "../src/native.js";
import { __cleanupRegisteredTempPathsForTest } from "../src/temp-cleanup.js";
import { TempWorkspaceCleanupCapability } from "../src/temp-workspace-owner.js";
import { tempWorkspace, tempWorkspaceSync } from "../src/temp.js";
import { useRealTempDirs } from "./helpers/vitest.js";
import * as cleanup from "../src/remove-path.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => {
  vi.restoreAllMocks();
  __resetNativeLoaderForTest();
  __resetFsSafeNativeConfigForTest();
});

describe.each(["async", "sync"] as const)("%s native empty cleanup dispatch", (variant) => {
  it.each(["empty", "populated", "legacy"] as const)("preserves the %s path", async (kind) => {
    configureFsSafeNative({ mode: "require" });
    const rootDir = await tempRoot("fs-safe-native-empty-dispatch-");
    const remove = vi.fn((_parent: number, name: string) => {
      fsSync.rmSync(path.join(rootDir, name), { recursive: true });
      return { outcome: "removed" as const };
    });
    const empty = vi.fn((_parent: number, name: string) => {
      if (kind === "populated") return { outcome: "not-empty" as const };
      fsSync.rmdirSync(path.join(rootDir, name));
      return { outcome: "removed" as const };
    });
    const asyncRemove = vi.fn(async (...args: [number, string]) => remove(...args));
    __setNativeLoaderForTest(() => ({
      closeOwnedFd: fsSync.closeSync,
      ownedTreeRemovalAvailable: () => true,
      renameNoReplace: (_from: number, name: string, _to: number, renamed: string) =>
        fsSync.renameSync(path.join(rootDir, name), path.join(rootDir, renamed)),
      removeOwnedTree: asyncRemove,
      removeOwnedTreeSync: remove,
      ...(kind === "legacy" ? {} : { tryRemoveEmptyOwnedTree: empty }),
    }) as unknown as NativeBinding);
    const options = { rootDir, prefix: "workspace-", cleanupSafety: "require-bounded" as const };
    const workspace = variant === "async" ? await tempWorkspace(options) : tempWorkspaceSync(options);
    if (kind === "populated") {
      fsSync.writeFileSync(path.join(workspace.dir, "owned"), "owned");
      // Windows may defer directory timestamp updates after child creation.
      fsSync.utimesSync(workspace.dir, 0, 1);
    }
    expect(await workspace.cleanup()).toBe("removed");
    expect(empty).toHaveBeenCalledTimes(kind === "empty" ? 1 : 0);
    expect(remove).toHaveBeenCalledTimes(kind === "empty" ? 0 : 1);
    expect(asyncRemove).toHaveBeenCalledTimes(variant === "async" && kind !== "empty" ? 1 : 0);
    expect(await workspace.cleanup()).toBe("missing");
  });
});

describe.each(["async", "sync"] as const)("%s empty workspace cleanup", (variant) => {
  async function create() {
    configureFsSafeNative({ mode: "off" });
    const rootDir = await tempRoot("fs-safe-empty-cleanup-");
    const options = { rootDir, prefix: "workspace-" };
    return variant === "async" ? await tempWorkspace(options) : tempWorkspaceSync(options);
  }

  it.skipIf(process.platform === "win32")("removes an empty quarantine without recursive rm", async () => {
    const workspace = await create();
    const rm = vi.spyOn(fs, "rm");
    const rmSync = vi.spyOn(fsSync, "rmSync");
    const rmdir = vi.spyOn(fs, "rmdir");
    const rmdirSync = vi.spyOn(fsSync, "rmdirSync");
    expect(await workspace.cleanup()).toBe("removed");
    expect(await workspace.cleanup()).toBe("missing");
    expect(rm).not.toHaveBeenCalled();
    expect(rmSync).not.toHaveBeenCalled();
    expect(rmdir).toHaveBeenCalledTimes(variant === "async" ? 1 : 0);
    expect(rmdirSync).toHaveBeenCalledTimes(variant === "sync" ? 1 : 0);
    expect(fsSync.existsSync(workspace.dir)).toBe(false);
  });

  it("keeps recursive cleanup for populated workspaces", async () => {
    const workspace = await create();
    fsSync.mkdirSync(path.join(workspace.dir, "nested"));
    fsSync.writeFileSync(path.join(workspace.dir, "nested", "owned"), "owned");
    const rm = vi.spyOn(cleanup, "removePath");
    const rmSync = vi.spyOn(cleanup, "removePathSync");
    expect(await workspace.cleanup()).toBe("removed");
    expect(rm).toHaveBeenCalledTimes(variant === "async" ? 1 : 0);
    expect(rmSync).toHaveBeenCalledTimes(variant === "sync" ? 1 : 0);
    expect(fsSync.existsSync(workspace.dir)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("preserves a quarantine replaced during the failed empty removal", async () => {
    const workspace = await create();
    let quarantine = "";
    const swap = (target: fsSync.PathLike) => {
      quarantine = target.toString();
      fsSync.writeFileSync(path.join(quarantine, "owned"), "owned");
      fsSync.renameSync(quarantine, `${quarantine}.original`);
      fsSync.mkdirSync(quarantine);
      fsSync.writeFileSync(path.join(quarantine, "keep"), "replacement");
      throw Object.assign(new Error("directory is not empty"), { code: "ENOTEMPTY" });
    };
    if (variant === "async") vi.spyOn(fs, "rmdir").mockImplementationOnce(async (target) => swap(target));
    else vi.spyOn(fsSync, "rmdirSync").mockImplementationOnce(swap);
    const rm = vi.spyOn(fs, "rm");
    const rmSync = vi.spyOn(fsSync, "rmSync");
    expect(await workspace.cleanup()).toBe("indeterminate");
    expect(await workspace.cleanup()).toBe("indeterminate");
    expect(rm).not.toHaveBeenCalled();
    expect(rmSync).not.toHaveBeenCalled();
    expect(fsSync.readFileSync(path.join(quarantine, "keep"), "utf8")).toBe("replacement");
    expect(fsSync.readFileSync(path.join(`${quarantine}.original`, "owned"), "utf8")).toBe("owned");
  });

  it.skipIf(process.platform === "win32")("does not treat unchanged timestamps as proof that a workspace is empty", async () => {
    const workspace = await create();
    const initial = fsSync.lstatSync(workspace.dir, { bigint: true });
    fsSync.writeFileSync(path.join(workspace.dir, "owned"), "owned");
    const lstat = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stat = lstat(...args);
      if (args[0] === workspace.dir && args[1]?.bigint) {
        Object.assign(stat!, { mtimeNs: initial.mtimeNs, ctimeNs: initial.ctimeNs });
      }
      return stat;
    });
    const rmdir = vi.spyOn(fs, "rmdir");
    const rmdirSync = vi.spyOn(fsSync, "rmdirSync");
    const recursive = vi.spyOn(fsSync, "rmSync");
    expect(await workspace.cleanup()).toBe("removed");
    expect(rmdir).toHaveBeenCalledTimes(variant === "async" ? 1 : 0);
    if (variant === "sync") {
      // Node 22 also calls the exported rmdirSync during recursive removal.
      expect(rmdirSync.mock.calls[0]?.[0]).toMatch(/\.fs-safe-workspace-cleanup-/);
      expect(recursive).toHaveBeenCalledTimes(1);
    } else {
      expect(rmdirSync).not.toHaveBeenCalled();
    }
    expect(fsSync.existsSync(workspace.dir)).toBe(false);
  });
});

const FALSY_THROWN_VALUES = [
  { label: "undefined", value: undefined },
  { label: "null", value: null },
  { label: "false", value: false },
  { label: "+0", value: +0 },
  { label: "-0", value: -0 },
  { label: "empty string", value: "" },
  { label: "0n", value: 0n },
  { label: "NaN", value: Number.NaN },
] as const;

describe.each(["async", "sync"] as const)("%s falsy cleanup failures", (mode) => {
  afterEach(() => {
    vi.restoreAllMocks();
    __cleanupRegisteredTempPathsForTest();
  });
  async function create() {
    configureFsSafeNative({ mode: "off" });
    const rootDir = await tempRoot(`fs-safe-falsy-cleanup-${mode}-`);
    const options = { rootDir, prefix: "workspace-" };
    return mode === "sync" ? tempWorkspaceSync(options) : await tempWorkspace(options);
  }

  it.each(FALSY_THROWN_VALUES)("preserves a recursive-removal throw of $label", async ({ value }) => {
    const workspace = await create();
    fsSync.writeFileSync(`${workspace.dir}/owned`, "owned");
    const remove = mode === "sync"
      ? vi.spyOn(cleanup, "removePathSync").mockImplementationOnce(() => { throw value; })
      : vi.spyOn(cleanup, "removePath").mockRejectedValueOnce(value);
    let returned = false;
    let caught: unknown;
    try {
      // Invoke sync cleanup directly, preserving the synchronous throw contract.
      if (mode === "sync") workspace.cleanup();
      else await workspace.cleanup();
      returned = true;
    } catch (error) { caught = error; }
    expect(returned).toBe(false);
    expect(Object.is(caught, value)).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    await expect(fs.lstat(workspace.dir)).rejects.toMatchObject({ code: "ENOENT" });
    if (mode === "sync") expect(workspace.cleanup()).toBe("indeterminate");
    else await expect(workspace.cleanup()).resolves.toBe("indeterminate");
  });

  it.each(FALSY_THROWN_VALUES)("maps a quarantine guard throw of $label to indeterminate", async ({ value }) => {
    const workspace = await create();
    const original = TempWorkspaceCleanupCapability.prototype.assertCurrent;
    let assertions = 0;
    vi.spyOn(TempWorkspaceCleanupCapability.prototype, "assertCurrent")
      .mockImplementation(function (this: TempWorkspaceCleanupCapability) {
        assertions += 1;
        // The sixth check guards removal after five parent/quarantine checks.
        if (assertions === 6) throw value;
        original.call(this);
      });
    const remove = mode === "sync" ? vi.spyOn(cleanup, "removePathSync") : vi.spyOn(cleanup, "removePath");
    if (mode === "sync") expect(workspace.cleanup()).toBe("indeterminate");
    else await expect(workspace.cleanup()).resolves.toBe("indeterminate");
    expect(assertions).toBe(6);
    expect(remove).not.toHaveBeenCalled();
    await expect(fs.lstat(workspace.dir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
