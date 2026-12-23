import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __resetNativeLoaderForTest, __setNativeLoaderForTest } from "../src/native.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { errno } from "./helpers/errno.js";
import { rememberCreatedTarget, type PublishFailureState } from "../src/publish-file-failure.js";
import { publishFileExclusive, type PublishFileExclusiveStrategy } from "../src/publish-file.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";

const { tempRoot } = useTempDirs();
const native = loadTestNative("optional");

afterEach(() => {
  __resetFsSafeNativeConfigForTest();
  __resetNativeLoaderForTest();
  __setFsSafeTestHooksForTest();
  vi.restoreAllMocks();
});

async function fixture(prefix: string, bytes: string) {
  const root = await tempRoot(prefix);
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  await fs.writeFile(source, bytes);
  function publish(strategy: PublishFileExclusiveStrategy) {
    return publishFileExclusive({ sourcePath: source, targetPath: target, strategy });
  }
  return { root, source, target, publish };
}

function forceNativeClone(source: string, target: string) {
  let targetFd: number | undefined;
  __setNativeLoaderForTest(() => ({
    ...native!,
    linkBeneath() { throw errno("EXDEV", "force clone"); },
    cloneFileExclusive() {
      fsSync.copyFileSync(source, target, fsSync.constants.COPYFILE_EXCL);
      targetFd = fsSync.openSync(target, "r+");
      return targetFd;
    },
    closeOwnedFd: fsSync.closeSync,
  }));
  configureFsSafeNative({ mode: "require" });
  return () => targetFd;
}

describe("exclusive publication failure fencing", () => {
  it("closes the acquired source if reading the strategy fails", async () => {
    const f = await fixture("fs-safe-publish-option-", "source");
    const source = await fs.open(f.source, "r");
    const open = vi.spyOn(fs, "open").mockResolvedValueOnce(source);
    const close = vi.spyOn(source, "close");
    const failure = new Error("strategy unavailable");
    try {
      await expect(publishFileExclusive({
        sourcePath: f.source,
        targetPath: f.target,
        get strategy(): "link-required" {
          expect(open).toHaveBeenCalledOnce();
          throw failure;
        },
      })).rejects.toBe(failure);
      expect(close).toHaveBeenCalledOnce();
      expect(source.fd).toBe(-1);
    } finally {
      if (source.fd !== -1) await source.close();
    }
  });

  it("records exact, numeric and cleanup identities from one observation", () => {
    const fields: string[] = [];
    const ino = 9_007_199_254_740_993n;
    const state: PublishFailureState = {
      phase: "copy-create", targetCreated: false, preserveTarget: false,
    };
    rememberCreatedTarget(state, {
      get dev() { fields.push("dev"); return 7; },
      get ino() { fields.push("ino"); return ino; },
    }, "copy-verify");

    expect(fields).toEqual(["dev", "ino"]);
    expect(state).toMatchObject({
      phase: "copy-verify", targetCreated: true,
      exactTargetIdentity: { dev: 7n, ino },
      targetIdentity: { dev: 7, ino: 9_007_199_254_740_992 },
      targetCleanupIdentity: { dev: 7, ino },
    });
  });

  itPosix("rejects source directories and symlinks before creating a target", async () => {
    const { root, source, target } = await fixture("fs-safe-publish-source-refusal-", "content");
    const link = path.join(root, "link");
    await fs.symlink(source, link);

    for (const sourcePath of [root, link]) {
      await expect(publishFileExclusive({ sourcePath, targetPath: target, strategy: "link-required" }))
        .rejects.toMatchObject({ code: "not-file" });
    }
    await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a mismatched parent receipt and expected source identity", async () => {
    const { root, source, target } = await fixture("fs-safe-publish-receipt-", "source");
    const other = path.join(root, "other");
    await fs.writeFile(other, "other");

    const input = { sourcePath: source, targetPath: target, strategy: "link-required" } as const;
    await expect(publishFileExclusive({ ...input, parentReceipt: { path: path.join(root, "wrong") } as never }))
      .rejects.toMatchObject({ code: "path-mismatch" });
    await expect(publishFileExclusive({ ...input, expectedSourceIdentity: await fs.stat(other) }))
      .rejects.toMatchObject({ code: "path-mismatch" });
    await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an unsafe Number source expectation even when numeric fstat rounds to it", async () => {
    configureFsSafeNative({ mode: "off" });
    const { source, target } = await fixture("fs-safe-publish-rounded-", "source");
    const exact = await fs.stat(source, { bigint: true });
    const rounded = Number(2n ** 54n);
    const fstat = fsSync.fstatSync;
    vi.spyOn(fsSync, "fstatSync").mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
      const stat = options?.bigint ? fstat(fd, { bigint: true }) : fstat(fd);
      return !options?.bigint && stat.isFile() ? Object.assign(stat, { ino: rounded }) : stat;
    }) as typeof fsSync.fstatSync);
    await expect(publishFileExclusive({
      sourcePath: source, targetPath: target, strategy: "link-required",
      expectedSourceIdentity: { dev: Number(exact.dev), ino: rounded },
    })).rejects.toMatchObject({ code: "path-mismatch" });
    await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { strategy: "link-required", method: "hardlink", phase: "hardlink-verify", bytes: "source", prefix: "fs-safe-publish-target-swap-" },
    { strategy: "link-or-copy", method: "exclusive-copy", phase: "copy-verify", bytes: "copy source", prefix: "fs-safe-publish-copy-swap-" },
  ] as const)("preserves a replacement discovered after $method creation", async ({ strategy, method, phase, bytes, prefix }) => {
    configureFsSafeNative({ mode: "off" });
    const { root, target, publish } = await fixture(prefix, bytes);
    const created = path.join(root, "created");
    if (method === "exclusive-copy") {
      vi.spyOn(fs, "link").mockRejectedValueOnce(errno("EXDEV", "cross-device"));
    }
    __setFsSafeTestHooksForTest({
      async afterPublishTargetCreated(actual) {
        expect(actual).toBe(method);
        await fs.rename(target, created);
        await fs.writeFile(target, "replacement");
      },
    });

    await expect(publish(strategy)).rejects.toMatchObject({
      code: "path-mismatch",
      details: { phase, cleanup: "preserved", targetCreated: true },
    });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("replacement");
    await expect(fs.readFile(created, "utf8")).resolves.toBe(bytes);
  });

  it.each([
    ["null", () => null],
    ["undefined", () => undefined],
    ["an unreadable error code", () => ({ get code() { throw new Error("unreadable"); } })],
  ] as const)("preserves the publication failure when cleanup rejects with %s", async (_label, rejection) => {
    configureFsSafeNative({ mode: "off" });
    const { target, publish } = await fixture("fs-safe-publish-cleanup-error-", "content");
    const cause = new Error("post-create check failed");
    __setFsSafeTestHooksForTest({ afterPublishTargetCreated() { throw cause; } });
    const remove = vi.spyOn(fs, "rm").mockRejectedValueOnce(rejection());

    const failure = await publish("link-required").catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "helper-failed",
      details: { phase: "hardlink-verify", targetCreated: true, cleanup: "unknown" },
    });
    expect((failure as Error).cause).toBe(cause);
    expect(remove).toHaveBeenCalledExactlyOnceWith(target);
    await expect(fs.readFile(target, "utf8")).resolves.toBe("content");
  });

  it("rolls back a hardlink if the pinned source path changes after creation", async () => {
    configureFsSafeNative({ mode: "off" });
    const { root, source, target, publish } = await fixture("fs-safe-publish-source-swap-", "source");
    const oldSource = path.join(root, "old-source");
    __setFsSafeTestHooksForTest({
      async afterPublishTargetCreated() {
        await fs.rename(source, oldSource);
        await fs.writeFile(source, "replacement");
      },
    });

    await expect(publish("link-required")).rejects.toMatchObject({
      code: "path-mismatch",
      details: { phase: "hardlink-verify", cleanup: "removed", targetCreated: true },
    });
    await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(source, "utf8")).resolves.toBe("replacement");
    await expect(fs.readFile(oldSource, "utf8")).resolves.toBe("source");
  });

  it("rolls back an exclusive-copy target when the post-create hook fails", async () => {
    configureFsSafeNative({ mode: "off" });
    const { target, publish } = await fixture("fs-safe-publish-copy-hook-failure-", "copy source");

    vi.spyOn(fs, "link").mockRejectedValueOnce(errno("EXDEV", "cross-device"));
    __setFsSafeTestHooksForTest({
      afterPublishTargetCreated(method) {
        expect(method).toBe("exclusive-copy");
        throw new Error("verification unavailable");
      },
    });

    await expect(publish("link-or-copy")).rejects.toMatchObject({
      code: "helper-failed",
      details: { phase: "copy-verify", cleanup: "removed", targetCreated: true },
    });
    await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.runIf(Boolean(native))("preserves the only remaining name after a post-rename verification failure", async () => {
    const { source, target, publish } = await fixture("fs-safe-publish-rename-failure-", "content");

    __setFsSafeTestHooksForTest({
      afterPublishTargetCreated(method) {
        expect(method).toBe("rename-noreplace");
        throw new Error("post-rename verification unavailable");
      },
    });

    await expect(publish("rename-noreplace")).rejects.toMatchObject({
      code: "helper-failed",
      details: { phase: "rename-verify", cleanup: "preserved", targetCreated: true },
    });
    await expect(fs.access(source)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("content");
  });

  it.runIf(Boolean(native))("preserves a replacement target detected after native rename", async () => {
    const { root, target, publish } = await fixture("fs-safe-publish-rename-swap-", "content");
    const renamed = path.join(root, "renamed");
    __setFsSafeTestHooksForTest({
      async afterPublishTargetCreated() {
        await fs.rename(target, renamed);
        await fs.writeFile(target, "replacement");
      },
    });
    await expect(publish("rename-noreplace")).rejects.toMatchObject({
      code: "path-mismatch",
      details: { phase: "rename-verify", cleanup: "preserved" },
    });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("replacement");
    await expect(fs.readFile(renamed, "utf8")).resolves.toBe("content");
  });

  it.runIf(Boolean(native))("fails if the source name unexpectedly survives native rename", async () => {
    const { source, target, publish } = await fixture("fs-safe-publish-rename-source-survives-", "content");

    __setFsSafeTestHooksForTest({
      async afterPublishTargetCreated() {
        await fs.writeFile(source, "replacement");
      },
    });
    await expect(publish("rename-noreplace")).rejects.toMatchObject({
      code: "path-mismatch",
      details: { phase: "rename-verify", cleanup: "preserved" },
    });
    await expect(fs.readFile(source, "utf8")).resolves.toBe("replacement");
    await expect(fs.readFile(target, "utf8")).resolves.toBe("content");
  });

  it.runIf(Boolean(native))("falls through both classified native-copy failures to the fenced JS copy", async () => {
    const { target, publish } = await fixture("fs-safe-publish-native-fallbacks-", "content");

    __setNativeLoaderForTest(() => ({
      ...native!,
      linkBeneath() {
        throw errno("EXDEV", "force copy");
      },
      cloneFileExclusive() {
        throw errno("ENOTSUP", "clone unsupported");
      },
      async copyFileRangeExclusive() {
        return { fd: -1, bytes: 0, errorCode: "EOPNOTSUPP", errorMessage: "range unsupported" };
      },
    }));
    configureFsSafeNative({ mode: "require" });
    await expect(publish("link-or-copy")).resolves.toMatchObject({ method: "exclusive-copy" });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("content");
  });

  it.runIf(Boolean(native))("propagates an unclassified native clone failure without leaving a target", async () => {
    const { target, publish } = await fixture("fs-safe-publish-native-failure-", "content");

    __setNativeLoaderForTest(() => ({
      ...native!,
      linkBeneath() {
        throw errno("EXDEV", "force copy");
      },
      cloneFileExclusive() {
        throw errno("EIO", "clone I/O failure");
      },
    }));
    configureFsSafeNative({ mode: "require" });
    await expect(publish("link-or-copy")).rejects.toMatchObject({ code: "EIO" });
    await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  for (const [title, operation] of [
    ["rolls back when JavaScript copy mode normalization fails", "chmod"],
    ["rolls back when an exclusive copy cannot make write progress", "write"],
  ] as const) {
    it(title, async () => {
      configureFsSafeNative({ mode: "off" });
      const { target, publish } = await fixture("fs-safe-publish-copy-failure-", "content");
      vi.spyOn(fs, "link").mockRejectedValueOnce(errno("EXDEV", "force copy"));
      const realOpen = fs.open.bind(fs);
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        if (String(args[0]) === target && args[1] === "wx+") {
          if (operation === "chmod") vi.spyOn(handle, "chmod").mockRejectedValueOnce(errno("EACCES", "mode denied"));
          else vi.spyOn(handle, "write").mockResolvedValueOnce({ bytesWritten: 0, buffer: Buffer.alloc(0) });
        }
        return handle;
      });
      await expect(publish("link-or-copy")).rejects.toMatchObject({
        code: "helper-failed", details: { phase: "copy-verify", cleanup: "removed" },
      });
      await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }

  it.runIf(Boolean(native))("rolls back when native copy mode normalization fails", async () => {
    const { source, target, publish } = await fixture("fs-safe-publish-native-mode-failure-", "content");

    const targetFd = forceNativeClone(source, target);
    const realFchmod = fsSync.fchmodSync.bind(fsSync);
    vi.spyOn(fsSync, "fchmodSync").mockImplementation((fd, mode) => {
      if (fd === targetFd()) {
        throw errno("EACCES", "mode denied");
      }
      return realFchmod(fd, mode);
    });

    await expect(publish("link-or-copy")).rejects.toMatchObject({
      code: "helper-failed",
      details: { phase: "copy-verify", cleanup: "removed" },
    });
    await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(() => fsSync.fstatSync(targetFd()!)).toThrow(
      expect.objectContaining({ code: "EBADF" }),
    );
  });

  it.runIf(Boolean(native))("closes a native clone descriptor when target identity verification fails", async () => {
    const { root, source, target, publish } = await fixture("fs-safe-publish-native-target-swap-", "content");
    const created = path.join(root, "created");
    forceNativeClone(source, target);
    __setFsSafeTestHooksForTest({
      async afterPublishTargetCreated() {
        await fs.rename(target, created);
        await fs.writeFile(target, "replacement");
      },
    });
    await expect(publish("link-or-copy")).rejects.toMatchObject({ code: "path-mismatch", details: { cleanup: "preserved" } });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("replacement");
  });
});
