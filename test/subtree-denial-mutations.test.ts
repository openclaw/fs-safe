import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureSubtreeDenial, root, type Root, type RootWriteOptions } from "../src/root.js";
import { acquireFileLockSync } from "../src/file-lock.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __loadBundledNativeForTest, __resetNativeLoaderForTest } from "../src/native.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
let nativeAvailable = false;
try {
  __loadBundledNativeForTest();
  nativeAvailable = true;
} catch (error) {
  if (process.env.FS_SAFE_NATIVE_MODE === "require" &&
      process.platform !== "win32" && !process.versions.bun) throw error;
}

afterEach(() => {
  __resetFsSafeNativeConfigForTest();
  __resetNativeLoaderForTest();
  __setFsSafeTestHooksForTest();
});

type Operation = {
  name: string;
  run(safe: Root, source: string, options: RootWriteOptions): Promise<unknown>;
};
const operations: readonly Operation[] = [
  { name: "write", run: (safe, _source, options) => safe.write("value", "changed", options) },
  { name: "create", run: (safe, _source, options) => safe.create("new", "changed", options) },
  { name: "copy", run: (safe, source, options) => safe.copyIn("copied", source, options) },
  { name: "mkdir", run: (safe, _source, options) => safe.mkdir("new-dir", options) },
  { name: "remove", run: (safe, _source, options) => safe.remove("value", options) },
  { name: "move-overwrite", run: (safe, _source, options) => safe.move("value", "moved", { ...options, overwrite: true }) },
  { name: "append", run: (safe, _source, options) => safe.append("value", "changed", options) },
  {
    name: "openWritable",
    async run(safe, _source, options) {
      const opened = await safe.openWritable("value", { ...options, writeMode: "replace" });
      await opened.handle.close();
    },
  },
];

for (const route of [
  { name: "fallback", mode: "off" as const, enabled: true },
  { name: "native", mode: "require" as const, enabled: !process.versions.bun && nativeAvailable },
]) {
  describe.runIf(route.enabled)(`${route.name} anchored mutation fences`, () => {
    it.each(operations)("rechecks the anchor after the $name callback", async operation => {
      configureFsSafeNative({ mode: route.mode });
      const directory = await tempRoot("fs-safe-anchor-callback-");
      const anchor = path.join(directory, "cache");
      await fs.mkdir(anchor);
      const safe = await root(directory);
      const denial = captureSubtreeDenial(await root(anchor), ["private"]);
      const source = path.join(directory, "source");
      await fs.writeFile(source, "original");
      await fs.writeFile(path.join(directory, "value"), "original");
      if (operation.name === "move-overwrite") {
        await fs.writeFile(path.join(directory, "moved"), "destination");
      }
      let called = false;
      await expect(operation.run(safe, source, {
        durable: false,
        denyMutations: { anchoredSubtrees: [denial] },
        assertBeforeMutation() {
          if (called) return;
          called = true;
          fsSync.renameSync(anchor, `${anchor}-retained`);
          fsSync.mkdirSync(anchor);
        },
      })).rejects.toThrow();
      expect(called).toBe(true);
      expect(await fs.readFile(path.join(directory, "value"), "utf8")).toBe("original");
      for (const name of ["new", "copied", "new-dir"]) {
        await expect(fs.lstat(path.join(directory, name))).rejects.toMatchObject({ code: "ENOENT" });
      }
      if (operation.name === "move-overwrite") {
        expect(await fs.readFile(path.join(directory, "moved"), "utf8")).toBe("destination");
      } else {
        await expect(fs.lstat(path.join(directory, "moved"))).rejects.toMatchObject({ code: "ENOENT" });
      }
    });

    it("keeps an anchored deny when a callback mutates its transported input", async () => {
      configureFsSafeNative({ mode: route.mode });
      const directory = await tempRoot("fs-safe-anchor-snapshot-");
      const safe = await root(directory);
      const transported = structuredClone(captureSubtreeDenial(safe, ["private"]));
      const mutable = transported as { prefixes: string[] };
      await expect(safe.write("allowed/value", "changed", {
        durable: false,
        denyMutations: { anchoredSubtrees: [transported] },
        assertBeforeMutation() { mutable.prefixes[0] = "allowed"; },
      })).resolves.toBeUndefined();
      expect(await fs.readFile(path.join(directory, "allowed/value"), "utf8")).toBe("changed");
      await expect(fs.lstat(path.join(directory, "private"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("denies replacing a protected destination and preserves both files", async () => {
      configureFsSafeNative({ mode: route.mode });
      const directory = await tempRoot("fs-safe-anchor-overwrite-");
      const safe = await root(directory);
      await fs.mkdir(path.join(directory, "private"));
      await fs.writeFile(path.join(directory, "source"), "source bytes");
      await fs.writeFile(path.join(directory, "private/destination"), "destination bytes");
      const denial = captureSubtreeDenial(safe, ["private"]);
      await expect(safe.move("source", "private/destination", {
        overwrite: true,
        denyMutations: { anchoredSubtrees: [denial] },
      })).rejects.toMatchObject({ code: "denied-path" });
      expect(await fs.readFile(path.join(directory, "source"), "utf8")).toBe("source bytes");
      expect(await fs.readFile(path.join(directory, "private/destination"), "utf8")).toBe("destination bytes");
    });

    // Required native recursive removal is unavailable on Windows; its explicit
    // refusal is covered by root-remove-native-integration.test.ts.
    it.skipIf(route.mode === "require" && process.platform === "win32")(
      "stops a recursive walk after anchor loss without undoing completed removal", async () => {
        configureFsSafeNative({ mode: route.mode });
        const directory = await tempRoot("fs-safe-anchor-recursive-");
        const anchor = path.join(directory, "cache");
        const tree = path.join(directory, "tree");
        await fs.mkdir(anchor);
        await fs.mkdir(tree);
        for (const name of ["a", "b", "c"]) await fs.writeFile(path.join(tree, name), name);
        const denial = captureSubtreeDenial(await root(anchor), ["private"]);
        let swapped = false;
        __setFsSafeTestHooksForTest({
          beforeRootFallbackMutation(operation, target) {
            if (operation !== "remove" || target !== path.join(tree, "b")) return;
            expect(fsSync.existsSync(path.join(tree, "a"))).toBe(false);
            fsSync.renameSync(anchor, `${anchor}-retained`);
            fsSync.mkdirSync(anchor);
            swapped = true;
          },
        });
        const safe = await root(directory);
        await expect(safe.remove("tree", {
          recursive: true, order: "sorted",
          denyMutations: { anchoredSubtrees: [denial] },
        })).rejects.toThrow();
        expect(swapped).toBe(true);
        await expect(fs.lstat(path.join(tree, "a"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readFile(path.join(tree, "b"), "utf8")).toBe("b");
        expect(await fs.readFile(path.join(tree, "c"), "utf8")).toBe("c");
      },
    );

    it("denies a target alias into the protected subtree before generic alias rejection", async () => {
      configureFsSafeNative({ mode: route.mode });
      const directory = await tempRoot("fs-safe-anchor-target-alias-");
      const protectedDir = path.join(directory, "private");
      await fs.mkdir(protectedDir);
      await fs.writeFile(path.join(protectedDir, "value"), "protected");
      await fs.symlink(protectedDir, path.join(directory, "alias"), process.platform === "win32" ? "junction" : "dir");
      const safe = await root(directory);
      const denial = captureSubtreeDenial(safe, ["private"]);
      await expect(safe.write("alias/value", "changed", {
        durable: false,
        denyMutations: { anchoredSubtrees: [denial] },
      })).rejects.toMatchObject({ code: "denied-path" });
      expect(await fs.readFile(path.join(protectedDir, "value"), "utf8")).toBe("protected");
    });
  });
}

it.runIf(!process.versions.bun && nativeAvailable)("fences native no-replace move after its callback", async () => {
  configureFsSafeNative({ mode: "require" });
  const directory = await tempRoot("fs-safe-anchor-native-move-");
  const anchor = path.join(directory, "cache");
  await fs.mkdir(anchor);
  await fs.writeFile(path.join(directory, "source"), "source bytes");
  const denial = captureSubtreeDenial(await root(anchor), ["private"]);
  const safe = await root(directory);
  let called = false;
  await expect(safe.move("source", "destination", {
    denyMutations: { anchoredSubtrees: [denial] },
    assertBeforeMutation() {
      if (called) return;
      called = true;
      fsSync.renameSync(anchor, `${anchor}-retained`);
      fsSync.mkdirSync(anchor);
    },
  })).rejects.toThrow();
  expect(called).toBe(true);
  expect(await fs.readFile(path.join(directory, "source"), "utf8")).toBe("source bytes");
  await expect(fs.lstat(path.join(directory, "destination"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects a declared anchor alias retargeted by the callback", async () => {
  configureFsSafeNative({ mode: "off" });
  const directory = await tempRoot("fs-safe-anchor-alias-");
  const initial = path.join(directory, "initial");
  const replacement = path.join(directory, "replacement");
  const alias = path.join(directory, "alias");
  await fs.mkdir(initial);
  await fs.mkdir(replacement);
  await fs.symlink(initial, alias, process.platform === "win32" ? "junction" : "dir");
  const denial = captureSubtreeDenial(await root(alias), ["private"]);
  const safe = await root(directory);
  await fs.writeFile(path.join(directory, "value"), "original");
  await expect(safe.remove("value", {
    denyMutations: { anchoredSubtrees: [denial] },
    assertBeforeMutation() {
      fsSync.unlinkSync(alias);
      fsSync.symlinkSync(replacement, alias, process.platform === "win32" ? "junction" : "dir");
    },
  })).rejects.toMatchObject({ code: "path-mismatch" });
  expect(await fs.readFile(path.join(directory, "value"), "utf8")).toBe("original");
});

it("fences synchronous lock creation after its callback", async () => {
  const directory = await tempRoot("fs-safe-anchor-sync-lock-");
  const anchor = path.join(directory, "cache");
  await fs.mkdir(anchor);
  const denial = captureSubtreeDenial(await root(anchor), ["private"]);
  let called = false;
  const lockRoot = await root(directory, {
    denyMutations: { anchoredSubtrees: [denial] },
    assertBeforeMutation() {
      if (called) return;
      called = true;
      fsSync.renameSync(anchor, `${anchor}-retained`);
      fsSync.mkdirSync(anchor);
    },
  });
  expect(() => acquireFileLockSync(path.join(directory, "value"), {
    lockRoot, lockPath: path.join(directory, "value.lock"),
    timeoutMs: 0, retry: { retries: 0 },
    payload: () => ({ owner: "test" }),
  })).toThrow();
  expect(called).toBe(true);
  expect(fsSync.existsSync(path.join(directory, "value.lock"))).toBe(false);
});

it("retains a held synchronous lock when its anchor is invalidated before release", async () => {
  const directory = await tempRoot("fs-safe-anchor-sync-release-");
  const anchor = path.join(directory, "cache");
  await fs.mkdir(anchor);
  const denial = captureSubtreeDenial(await root(anchor), ["private"]);
  const lockRoot = await root(directory, { denyMutations: { anchoredSubtrees: [denial] } });
  const lockPath = path.join(directory, "value.lock");
  const held = acquireFileLockSync(path.join(directory, "value"), {
    lockRoot, lockPath, timeoutMs: 0, retry: { retries: 0 },
    payload: () => ({ owner: "test" }),
  });
  const bytes = await fs.readFile(lockPath);
  const before = await fs.lstat(lockPath, { bigint: true });
  await fs.rename(anchor, `${anchor}-retained`);
  await fs.mkdir(anchor);
  try {
    expect(() => held.release()).toThrow();
    expect(await fs.readFile(lockPath)).toEqual(bytes);
    const after = await fs.lstat(lockPath, { bigint: true });
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
  } finally {
    await fs.rmdir(anchor);
    await fs.rename(`${anchor}-retained`, anchor);
    held.release();
  }
  await expect(fs.lstat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
});
