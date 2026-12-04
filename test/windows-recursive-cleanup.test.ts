import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardedRm, guardedRmSync } from "../src/guarded-mutation.js";
import { removePathSync } from "../src/remove-path.js";
import { tempWorkspace, tempWorkspaceSync } from "../src/temp.js";
import { tempFile } from "../src/temp-target.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __cleanupRegisteredTempPathForTest, registerTempPathForExit } from "../src/temp-cleanup.js";
import { withStagedArchiveDestination } from "../src/archive-staging.js";
import { writeStreamToTempSource } from "../src/file-store-boundary.js";
import { createMoveStageOwner } from "../src/move-path-stage.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); __resetFsSafeNativeConfigForTest(); });

// The reported Electron runtime follows junctions in recursive rm. Refuse that
// delegation so this regression also fails under otherwise-correct stock Node.
function refuseRecursiveRm() {
  const rm = fs.rm.bind(fs), rmSync = fsSync.rmSync.bind(fsSync);
  vi.spyOn(fs, "rm").mockImplementation((target, options) => {
    if (options?.recursive) throw new Error("unsafe recursive rm delegation");
    return rm(target, options);
  });
  vi.spyOn(fsSync, "rmSync").mockImplementation((target, options) => {
    if (options?.recursive) throw new Error("unsafe recursive rmSync delegation");
    return rmSync(target, options);
  });
}

async function fixture() {
  const base = await tempRoot("fs-safe-junction-cleanup-");
  const outside = path.join(base, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "keep.txt"), "outside sentinel");
  const populate = async (directory: string) => {
    await fs.mkdir(path.join(directory, "nested"));
    await fs.writeFile(path.join(directory, "nested", "owned"), "owned");
    await fs.symlink(outside, path.join(directory, "nested", "link"), process.platform === "win32" ? "junction" : "dir");
    await fs.symlink(path.join(outside, "missing"), path.join(directory, "dangling"), process.platform === "win32" ? "junction" : "dir");
  };
  return { base, outside, populate };
}

describe("Windows junction-safe removal algorithm", () => {
  it.for(["async", "sync"] as const)("accepts stored directory casing during %s cleanup", async (kind, context) => {
    const f = await fixture();
    const directory = path.join(f.base, "tree");
    const target = path.join(f.base, "TREE");
    await fs.mkdir(directory);
    try { await fs.lstat(target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return context.skip("case-sensitive fixture volume");
      throw error;
    }
    await f.populate(directory);
    refuseRecursiveRm();
    vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? "win32" : Reflect.get(target, key) }));
    if (kind === "async") await guardedRm({ target, recursive: true });
    else guardedRmSync({ target, recursive: true });
    await expect(fs.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(f.outside, "keep.txt"), "utf8")).toBe("outside sentinel");
  });

  it("refuses a different child when a junction parent is retargeted during admission", async () => {
    const f = await fixture();
    const parent = path.join(f.base, "parent");
    const replacement = path.join(f.base, "replacement");
    const alias = path.join(f.base, "parent-link");
    for (const directory of [parent, replacement]) {
      await fs.mkdir(path.join(directory, "tree"), { recursive: true });
      await fs.writeFile(path.join(directory, "tree", "keep"), "sentinel");
    }
    const kind = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(parent, alias, kind);
    const canonical = fsSync.realpathSync.native.bind(fsSync.realpathSync);
    vi.spyOn(fsSync.realpathSync, "native").mockImplementation((input, options) => {
      if (input === alias) {
        fsSync.unlinkSync(alias);
        fsSync.symlinkSync(replacement, alias, kind);
      }
      return canonical(input, options);
    });
    refuseRecursiveRm();
    vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? "win32" : Reflect.get(target, key) }));
    expect(() => removePathSync(path.join(alias, "tree"), { recursive: true })).toThrow(
      expect.objectContaining({ code: "path-mismatch" }),
    );
    for (const directory of [parent, replacement]) {
      expect(await fs.readFile(path.join(directory, "tree", "keep"), "utf8")).toBe("sentinel");
    }
  });

  it.each(["temp", "temp-exit", "sync"] as const)("cleans beneath a junction-backed parent (%s)", async kind => {
    const f = await fixture();
    const parent = path.join(f.base, "parent");
    const alias = path.join(f.base, "parent-link");
    await fs.mkdir(parent);
    await fs.symlink(parent, alias, process.platform === "win32" ? "junction" : "dir");
    const temp = kind === "sync" ? undefined : await tempFile({ rootDir: alias, prefix: "owned-" });
    const target = temp?.dir ?? path.join(alias, "tree");
    if (!temp) await fs.mkdir(target);
    await f.populate(target);
    refuseRecursiveRm();
    vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? "win32" : Reflect.get(target, key) }));
    if (kind === "temp") await temp!.cleanup();
    else if (kind === "temp-exit") __cleanupRegisteredTempPathForTest(target);
    else removePathSync(target, { recursive: true });
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(f.outside, "keep.txt"), "utf8")).toBe("outside sentinel");
  }, 30_000);

  it.each(["async", "sync", "exit", "move-async", "move-exit"] as const)("removes guarded trees and staging links without recursive rm (%s)", async kind => {
    const f = await fixture();
    const target = path.join(f.base, "tree");
    await fs.mkdir(target);
    const owner = kind.startsWith("move") ? await createMoveStageOwner(target) : undefined;
    owner?.record(await fs.lstat(target, { bigint: true }));
    await f.populate(target);
    const unregister = kind === "exit" ? registerTempPathForExit(target, {
      recursive: true, identity: await fs.lstat(target, { bigint: true }),
    }) : undefined;
    refuseRecursiveRm();
    // Exercise the Windows dispatch on other hosts too; Windows CI creates
    // actual junctions above, while other hosts use real directory symlinks.
    vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? "win32" : Reflect.get(target, key) }));
    try {
      if (kind === "async") await guardedRm({ target, recursive: true });
      else if (kind === "sync") guardedRmSync({ target, recursive: true });
      else if (kind === "move-async") await owner!.cleanup();
      else __cleanupRegisteredTempPathForTest(target);
      await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(path.join(f.outside, "keep.txt"), "utf8")).toBe("outside sentinel");
    } finally { unregister?.(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  }, 30_000);
});

describe.runIf(process.platform === "win32")("Windows junction-safe fallback cleanup", () => {
  it.each(["temp", "temp-exit", "workspace", "workspace-sync", "workspace-exit", "store", "archive"] as const)("preserves outside targets during %s cleanup", async kind => {
    configureFsSafeNative({ mode: "off" });
    const f = await fixture();
    let target = "";
    if (kind === "archive") {
      const destination = path.join(f.base, "destination");
      await fs.mkdir(destination);
      await withStagedArchiveDestination({ destinationRealDir: destination, run: async directory => {
        target = directory; await f.populate(directory); refuseRecursiveRm();
      } });
    } else if (kind === "store") {
      const source = await writeStreamToTempSource({ stream: Readable.from(["payload"]), mode: 0o600 });
      target = path.dirname(source.path); await f.populate(target); refuseRecursiveRm();
      await source.cleanup();
    } else if (kind === "temp" || kind === "temp-exit") {
      const temp = await tempFile({ rootDir: f.base, prefix: "owned-" });
      target = temp.dir; await f.populate(target); refuseRecursiveRm();
      if (kind === "temp-exit") __cleanupRegisteredTempPathForTest(target);
      else await temp.cleanup();
    } else if (kind === "workspace-sync") {
      const workspace = tempWorkspaceSync({ rootDir: f.base, prefix: "owned-" });
      target = workspace.dir; await f.populate(target); refuseRecursiveRm();
      expect(workspace.cleanup()).toBe("removed");
    } else {
      const workspace = await tempWorkspace({ rootDir: f.base, prefix: "owned-" });
      target = workspace.dir; await f.populate(target); refuseRecursiveRm();
      if (kind === "workspace-exit") __cleanupRegisteredTempPathForTest(target);
      else expect(await workspace.cleanup()).toBe("removed");
    }
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    // Workspace cleanup quarantines its public path. It must also remove that tree.
    expect((await fs.readdir(f.base)).filter(name => name.startsWith(".fs-safe-workspace-cleanup-"))).toEqual([]);
    expect(await fs.readFile(path.join(f.outside, "keep.txt"), "utf8")).toBe("outside sentinel");
  }, 30_000);
});
