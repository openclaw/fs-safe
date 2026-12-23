import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pinnedWrite from "../src/pinned-write.js";
import { realpathSync } from "../src/realpath.js";
import { withRootFallbackCompatibilityLock } from "../src/root-write-compatibility.js";
import { canReuseParentWithMutationAssertion } from "../src/root-write-lock-binding.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

function mockLock() {
  // Isolate destination resolution from the independently tested sidecar I/O.
  return vi.spyOn(pinnedWrite, "withPinnedWriteRenameIdentityLock")
    .mockImplementation(async (_params, run) => await run());
}

afterEach(() => vi.restoreAllMocks());

describe("Root compatibility destination resolution", () => {
  beforeEach(() => { mockLock(); });

  it.each([true, false])("admits case-folded canonical Root spelling only with the retained identity (same Root=%s)", async sameRoot => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const windowsRelative = path.win32.relative;
    const windowsJoin = path.win32.join;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      // Keep Windows path semantics when this deterministic identity test runs
      // on a POSIX host; all filesystem observations below are supplied here.
      vi.spyOn(path, "relative").mockImplementation(windowsRelative);
      vi.spyOn(path, "join").mockImplementation(windowsJoin);
      const rootPath = "C:\\workspace\\root";
      const targetPath = `${rootPath}\\target`;
      const candidateRoot = "C:\\workspace\\ROOT";
      vi.spyOn(realpathSync, "native").mockReturnValue(`${candidateRoot}\\target`);
      const lstat = vi.spyOn(fsSync, "lstatSync").mockImplementation(((candidate, options) => {
        expect(candidate).toBe(candidateRoot);
        expect(options).toEqual({ bigint: true });
        return {
          dev: 7n, ino: sameRoot ? 11n : 12n,
          isSymbolicLink: () => false, isDirectory: () => true,
        } as fsSync.BigIntStats;
      }) as typeof fsSync.lstatSync);
      const run = vi.fn();
      const result = withRootFallbackCompatibilityLock({
        rootPath, targetPath, rootIdentity: { dev: 7n, ino: 11n },
      }, run);
      if (sameRoot) {
        await expect(result).resolves.toBeUndefined();
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ targetPath, relativePath: "target" }));
      } else {
        await expect(result).rejects.toMatchObject({ code: "path-alias" });
        expect(run).not.toHaveBeenCalled();
        expect(pinnedWrite.withPinnedWriteRenameIdentityLock).not.toHaveBeenCalled();
      }
      expect(lstat).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("resolves an existing destination once before dispatch and freshly at every mutation", async () => {
    const directory = await tempRoot("fs-safe-lock-resolution-");
    const target = path.join(directory, "target");
    await fs.writeFile(target, "previous");
    const resolve = vi.spyOn(realpathSync, "native");
    const lstat = vi.spyOn(fsSync, "lstatSync");
    const mutation = vi.fn();

    await withRootFallbackCompatibilityLock({
      rootPath: directory, targetPath: target, assertBeforeMutation: mutation,
    }, async binding => {
      expect(binding).toMatchObject({ targetPath: target, relativePath: "target" });
      expect(resolve.mock.calls).toEqual([[target]]);
      expect(lstat).not.toHaveBeenCalled();
      for (let pass = 1; pass <= 2; pass++) {
        binding.assertBeforeMutation();
        expect(resolve).toHaveBeenCalledTimes(pass + 1);
        expect(mutation).toHaveBeenCalledTimes(pass);
      }
    });
    expect(pinnedWrite.withPinnedWriteRenameIdentityLock).toHaveBeenCalledWith({
      rootPath: directory, targetPath: target, relativeTargetPath: "target",
    }, expect.any(Function));
    expect(lstat).not.toHaveBeenCalled();
  });

  it.each(["after lock selection", "inside mutation callback"])(
    "rejects a changed effective destination %s", async phase => {
      const directory = await tempRoot("fs-safe-lock-resolution-change-");
      const target = path.join(directory, "target"), other = path.join(directory, "other");
      await fs.writeFile(target, "previous");
      let changed = false;
      const resolve = realpathSync.native;
      vi.spyOn(realpathSync, "native").mockImplementation(candidate =>
        candidate === target && changed ? other : resolve(candidate));
      vi.mocked(pinnedWrite.withPinnedWriteRenameIdentityLock).mockImplementation(async (_params, run) => {
        if (phase === "after lock selection") changed = true;
        return await run();
      });
      const mutate = vi.fn(() => { changed = true; });
      await expect(withRootFallbackCompatibilityLock({
        rootPath: directory, targetPath: target, assertBeforeMutation: mutate,
      }, async binding => binding.assertBeforeMutation())).rejects.toMatchObject({ code: "path-mismatch" });
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(target, "utf8")).toBe("previous");
    },
  );

  it("keeps missing-component resolution bounded by the existing root", async () => {
    const directory = await tempRoot("fs-safe-lock-resolution-missing-");
    const parent = path.join(directory, "missing");
    const target = path.join(parent, "target");
    const resolve = vi.spyOn(realpathSync, "native");
    const lstat = vi.spyOn(fsSync, "lstatSync");
    await withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: target }, async binding => {
      expect(binding).toMatchObject({ targetPath: target, relativePath: path.join("missing", "target") });
    });
    expect(resolve.mock.calls).toEqual([[target], [directory]]);
    expect(lstat.mock.calls.map(([candidate]) => candidate)).toEqual([target, parent, directory]);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it.each(["ENOENT", "ENOTDIR"])("does not treat an existing unresolved path as missing (%s)", async code => {
    const directory = await tempRoot("fs-safe-lock-resolution-unresolved-");
    const target = path.join(directory, "target");
    await fs.writeFile(target, "previous");
    const failure = Object.assign(new Error("canonical resolution failed"), { code });
    const realpath = realpathSync.native;
    const resolve = vi.spyOn(realpathSync, "native").mockImplementation(candidate => {
      if (candidate === target) throw failure;
      return realpath(candidate);
    });
    // A dangling link has this same shape: realpath reports missing, but lstat
    // still sees the entry. The ancestor fallback must not bypass that entry.
    const lstat = vi.spyOn(fsSync, "lstatSync");
    await expect(withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: target }, vi.fn()))
      .rejects.toBe(failure);
    expect(resolve.mock.calls).toEqual([[target], [target]]);
    expect(lstat.mock.calls.map(([candidate]) => candidate)).toEqual([target]);
    expect(pinnedWrite.withPinnedWriteRenameIdentityLock).not.toHaveBeenCalled();
  });

  it.each(["EACCES", "EPERM", "EIO"])("propagates %s without selecting a lexical lock", async code => {
    const directory = await tempRoot("fs-safe-lock-resolution-denied-");
    const target = path.join(directory, "target");
    const failure = Object.assign(new Error("canonical resolution denied"), { code });
    vi.spyOn(realpathSync, "native").mockImplementation(() => { throw failure; });
    const lstat = vi.spyOn(fsSync, "lstatSync");
    await expect(withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: target }, vi.fn()))
      .rejects.toBe(failure);
    expect(lstat).not.toHaveBeenCalled();
    expect(pinnedWrite.withPinnedWriteRenameIdentityLock).not.toHaveBeenCalled();
  });

  it.each(["UPPER", "caf\u00e9", "file name", "trailing."])(
    "retains lower-case ASCII lock admission for an existing effective spelling %s", async spelling => {
      const directory = await tempRoot("fs-safe-lock-resolution-spelling-");
      const target = path.join(directory, "target");
      // Model the resolver result so Windows filename normalization cannot
      // silently change the unsupported spelling used by this admission test.
      vi.spyOn(realpathSync, "native").mockReturnValue(path.join(directory, spelling));
      await expect(withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: target }, vi.fn()))
        .rejects.toMatchObject({ code: "path-alias" });
      expect(pinnedWrite.withPinnedWriteRenameIdentityLock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { spelling: "other", code: "path-mismatch" },
    { spelling: "TARGET", code: "path-alias" },
  ])("rejects $spelling leaf resolution after selecting an observation-only binding", async ({ spelling, code }) => {
    const directory = await tempRoot("fs-safe-lock-observation-leaf-");
    const target = path.join(directory, "target");
    await fs.writeFile(target, "previous");
    let changed = false;
    const realpath = realpathSync.native;
    vi.spyOn(realpathSync, "native").mockImplementation(candidate =>
      candidate === target && changed ? path.join(directory, spelling) : realpath(candidate));

    await expect(withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: target }, async binding => {
      expect(canReuseParentWithMutationAssertion(binding.assertBeforeMutation, directory, target)).toBe(true);
      changed = true;
      binding.assertBeforeMutation();
    })).rejects.toMatchObject({ code });

    expect(await fs.readFile(target, "utf8")).toBe("previous");
    expect(await fs.readdir(directory)).toEqual(["target"]);
  });

  it("preserves user revocation before diagnosing a changed lock binding", async () => {
    const directory = await tempRoot("fs-safe-lock-user-error-order-");
    const target = path.join(directory, "target");
    await fs.writeFile(target, "previous");
    let changed = false;
    const realpath = realpathSync.native;
    const resolve = vi.spyOn(realpathSync, "native").mockImplementation(candidate =>
      candidate === target && changed ? path.join(directory, "other") : realpath(candidate));
    vi.mocked(pinnedWrite.withPinnedWriteRenameIdentityLock).mockImplementation(async (_params, run) => {
      changed = true;
      return await run();
    });
    const revoked = new Error("user revoked mutation");
    const mutate = vi.fn(() => { throw revoked; });

    await expect(withRootFallbackCompatibilityLock({
      rootPath: directory, targetPath: target, assertBeforeMutation: mutate,
    }, async binding => binding.assertBeforeMutation())).rejects.toBe(revoked);

    expect(mutate).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(target);
    expect(await fs.readFile(target, "utf8")).toBe("previous");
  });
});

it("keeps the portable lock key and a native writer route", async () => {
  const directory = await tempRoot("fs-safe-binding-route-");
  const target = path.join(directory, "nested", "target");
  mockLock();
  let retained: (() => void) | undefined;
  await withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: target }, async binding => {
    expect(binding.relativePath).toBe(path.join("nested", "target"));
    expect(pinnedWrite.withPinnedWriteRenameIdentityLock).toHaveBeenCalledWith({
      rootPath: directory, targetPath: target, relativeTargetPath: "nested/target",
    }, expect.any(Function));
    expect(canReuseParentWithMutationAssertion(binding.assertBeforeMutation, directory, target)).toBe(true);
    expect(canReuseParentWithMutationAssertion(() => binding.assertBeforeMutation(), directory, target)).toBe(false);
    expect(canReuseParentWithMutationAssertion(binding.assertBeforeMutation.bind(undefined), directory, target)).toBe(false);
    expect(canReuseParentWithMutationAssertion(binding.assertBeforeMutation, directory, `${target}-other`)).toBe(false);
    expect(canReuseParentWithMutationAssertion(binding.assertBeforeMutation, `${directory}-other`, target)).toBe(false);
    binding.assertBeforeMutation();
    retained = binding.assertBeforeMutation;
  });
  expect(canReuseParentWithMutationAssertion(retained, directory, target)).toBe(false);
  expect(retained).toThrow(/expired/);
  await expect(fs.readdir(directory)).resolves.toEqual([]);
});

it("never marks a caller callback as an internal observation", async () => {
  const directory = await tempRoot("fs-safe-binding-callback-");
  const target = path.join(directory, "target");
  mockLock();
  const sentinel = new Error("caller revoked");
  const callback = Object.assign(vi.fn(() => { throw sentinel; }), { observationOnly: true });
  const params = { rootPath: directory, targetPath: target, assertBeforeMutation: callback };
  expect(canReuseParentWithMutationAssertion(callback, directory, target)).toBe(false);
  await withRootFallbackCompatibilityLock(params, async binding => {
    expect(canReuseParentWithMutationAssertion(binding.assertBeforeMutation, directory, target)).toBe(false);
    expect(() => binding.assertBeforeMutation()).toThrow(sentinel);
    expect(callback.mock.contexts).toEqual([params]);
  });
  expect(callback).toHaveBeenCalledTimes(1);
  await expect(fs.readdir(directory)).resolves.toEqual([]);
});

it("expires the internal observation when the locked operation rejects", async () => {
  const directory = await tempRoot("fs-safe-binding-failure-");
  const target = path.join(directory, "target");
  mockLock();
  const sentinel = new Error("write rejected");
  let retained: (() => void) | undefined;

  await expect(withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: target }, async binding => {
    retained = binding.assertBeforeMutation;
    expect(canReuseParentWithMutationAssertion(retained, directory, target)).toBe(true);
    throw sentinel;
  })).rejects.toBe(sentinel);

  expect(retained).toBeTypeOf("function");
  expect(canReuseParentWithMutationAssertion(retained, directory, target)).toBe(false);
  expect(retained).toThrow(/expired/);
  await expect(fs.readdir(directory)).resolves.toEqual([]);
});

it("keeps active observations isolated by target and lock lifetime", async () => {
  const directory = await tempRoot("fs-safe-binding-isolation-");
  const firstTarget = path.join(directory, "first");
  const secondTarget = path.join(directory, "second");
  mockLock();
  let secondAssertion: (() => void) | undefined;

  await withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: firstTarget }, async first => {
    await withRootFallbackCompatibilityLock({ rootPath: directory, targetPath: secondTarget }, async second => {
      secondAssertion = second.assertBeforeMutation;
      expect(canReuseParentWithMutationAssertion(first.assertBeforeMutation, directory, firstTarget)).toBe(true);
      expect(canReuseParentWithMutationAssertion(first.assertBeforeMutation, directory, secondTarget)).toBe(false);
      expect(canReuseParentWithMutationAssertion(secondAssertion, directory, secondTarget)).toBe(true);
      expect(canReuseParentWithMutationAssertion(secondAssertion, directory, firstTarget)).toBe(false);
    });
    expect(canReuseParentWithMutationAssertion(first.assertBeforeMutation, directory, firstTarget)).toBe(true);
    expect(canReuseParentWithMutationAssertion(secondAssertion, directory, secondTarget)).toBe(false);
    first.assertBeforeMutation();
    expect(secondAssertion).toThrow(/expired/);
  });
  await expect(fs.readdir(directory)).resolves.toEqual([]);
});
