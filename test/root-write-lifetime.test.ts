import fsSync from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureFsSafeNative, FsSafeError, root } from "../src/index.js";
import { __resetNativeLoaderForTest, __setNativeLoaderForTest } from "../src/native.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import * as verification from "../src/root-write-verification.js";
import { runPinnedWriteHelper } from "../src/pinned-write.js";
import { useRealTempDirs } from "./helpers/vitest.js";
import { loadTestNative, loadWindowsSimulationNative } from "./helpers/native-probe.js";

const nativeAvailable = Boolean(loadTestNative("required-env"));
const { tempRoot } = useRealTempDirs();
const verifyPublished = verification.verifyAtomicWriteResult;
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", originalPlatform);
  __setFsSafeTestHooksForTest();
  configureFsSafeNative({ mode: "auto" });
  __resetNativeLoaderForTest();
});

function expectClosed(fd: number) {
  expect(() => fsSync.fstatSync(fd)).toThrowError(expect.objectContaining({ code: "EBADF" }));
}

function trackOpenedHandles() {
  const handles: FileHandle[] = [];
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    handles.push(handle);
    return handle;
  });
  return handles;
}

async function expectPrivatePayload(target: string) {
  expect((await fs.stat(target)).mode & 0o777).toBe(0);
  await fs.chmod(target, 0o600);
  expect(await fs.readFile(target, "utf8")).toBe("payload");
}

describe.skipIf(process.platform === "win32")("FUSE accepted descriptor lifetime", () => {
  it.each(["matching", "changed", "unreadable", "outer replacement", "outer I/O"])(
    "%s content keeps proof and lock cleanup intact",
    async (scenario) => {
      configureFsSafeNative({ mode: "off" });
      const directory = await tempRoot("fs-safe-mode-fuse-");
      const target = path.join(directory, "target");
      const original = path.join(directory, "original");
      const mode = scenario === "unreadable" ? 0 : 0o600;
      const handles = trackOpenedHandles();
      let replacementReached = false;
      __setFsSafeTestHooksForTest({
        async afterPinnedWriteFallbackRename(targetPath) {
          replacementReached = true;
          expect(targetPath).toBe(target);
          await fs.rename(target, original);
          await fs.writeFile(target, scenario === "changed" ? "changed" : "payload", { mode });
        },
      });
      let retainedFd: number | undefined;
      const sentinel = Object.assign(new Error("outer verification failed"), { code: "EIO" });
      const verifier = vi.spyOn(verification, "verifyAtomicWriteResult").mockImplementation(async (params) => {
        retainedFd = params.fd;
        expect(fsSync.fstatSync(params.fd).ino).toBe((await fs.stat(target)).ino);
        expect(fsSync.fstatSync(params.fd).ino).not.toBe((await fs.stat(original)).ino);
        expect(handles.find((handle) => handle.fd === params.fd)).toBeDefined();
        if (scenario === "outer replacement") {
          await fs.rename(target, path.join(directory, "accepted"));
          await fs.writeFile(target, "payload", { mode });
        } else if (scenario === "outer I/O") {
          const realLstat = fsSync.lstatSync.bind(fsSync);
          vi.spyOn(fsSync, "lstatSync").mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
            if (String(args[0]) === target) throw sentinel;
            return realLstat(...args);
          }) as typeof fsSync.lstatSync);
        }
        await verifyPublished(params);
      });
      const safe = await root(directory, { renameIdentity: "verify-content-with-lock" });
      const pending = safe.write("target", "payload", { mode });
      if (scenario === "matching" || (scenario === "unreadable" && process.getuid?.() === 0)) {
        await expect(pending).resolves.toBeUndefined();
      } else if (scenario === "outer I/O") {
        await expect(pending).rejects.toBe(sentinel);
      } else if (scenario === "unreadable") {
        await expect(pending).rejects.toMatchObject({ code: "invalid-path", cause: { code: "EACCES" } });
      } else {
        await expect(pending).rejects.toMatchObject({ code: "path-mismatch" });
      }
      expect(replacementReached).toBe(true);
      expect(verifier).toHaveBeenCalledTimes(
        scenario === "changed" || (scenario === "unreadable" && process.getuid?.() !== 0) ? 0 : 1,
      );
      if (retainedFd !== undefined) expectClosed(retainedFd);
      expect(handles.every((handle) => handle.fd === -1)).toBe(true);
      vi.restoreAllMocks();
      expect((await fs.stat(target)).mode & 0o777).toBe(mode);
      expect((await fs.stat(original)).mode & 0o777).toBe(mode);
      await fs.chmod(target, 0o600);
      await fs.chmod(original, 0o600);
      expect(await fs.readFile(target, "utf8")).toBe(scenario === "changed" ? "changed" : "payload");
      expect(await fs.readFile(original, "utf8")).toBe("payload");
      expect((await fs.readdir(directory)).sort()).toEqual(
        scenario === "outer replacement" ? ["accepted", "original", "target"] : ["original", "target"],
      );
    },
  );
});

const payload = "published bytes";
const ioFailures = ["EIO", "EACCES", "EPERM", "EEXIST"] as const;
const attacks = [
  "none", "same bytes", "different bytes", "symlink", "hardlink", "late hardlink",
  "parent escape", "parent rebind", "root escape", "root rebind", ...ioFailures,
] as const;
type Attack = typeof attacks[number];

for (const backend of ["javascript", "native", "windows fallback branch"] as const) {
  const unavailable = process.platform === "win32" || (backend === "native" && !nativeAvailable);
  function selectBackend() {
    configureFsSafeNative({ mode: backend === "native" ? "require" : "off" });
    if (backend === "windows fallback branch") Object.defineProperty(process, "platform", { value: "win32" });
  }

  describe.skipIf(unavailable)(
    `Root retained publication descriptor: ${backend}`,
    () => {
      it.each([0o000, 0o600].flatMap((mode) =>
        (["write", "create"] as const).flatMap((operation) =>
          attacks.map((attack) => ({ mode, operation, attack })),
        ),
      ))("$operation mode $mode: $attack", async ({ mode, operation, attack }) => {
        selectBackend();
        const sandbox = await tempRoot("fs-safe-write-verification-");
        const workspace = path.join(sandbox, "workspace");
        const parent = path.join(workspace, "parent");
        const outside = path.join(sandbox, "outside");
        const target = path.join(parent, "target");
        const outsideFile = path.join(outside, "untouched");
        await fs.mkdir(parent, { recursive: true });
        await fs.mkdir(outside);
        await fs.writeFile(outsideFile, "outside bytes");
        if (operation === "write") await fs.writeFile(target, "old bytes");
        const safe = await root(workspace);
        const ioFailure = ioFailures.some(code => code === attack);
        const sentinel = Object.assign(new Error("post-publication I/O failure"), { code: attack });
        let retainedFd: number | undefined;
        let publishedPath = target;
        let injected = false;
        const realLstat = fsSync.lstatSync.bind(fsSync);
        const inject = (kind: Attack) => {
          injected = true;
          if (kind === "same bytes" || kind === "different bytes" || kind === "symlink") {
            publishedPath = path.join(parent, "original");
            fsSync.renameSync(target, publishedPath);
            if (kind === "symlink") {
              fsSync.symlinkSync(outsideFile, target);
            } else {
              fsSync.writeFileSync(target, kind === "same bytes" ? payload : "raced bytes", { mode });
            }
          } else if (kind === "hardlink" || kind === "late hardlink") {
            fsSync.linkSync(target, path.join(parent, "alias"));
          } else if (kind === "root escape" || kind === "parent escape" || kind === "root rebind" || kind === "parent rebind") {
            const rootSwap = kind === "root escape" || kind === "root rebind";
            const selected = rootSwap ? workspace : parent;
            const moved = path.join(outside, rootSwap ? "moved-root" : "moved-parent");
            fsSync.renameSync(selected, moved);
            if (kind === "root escape" || kind === "parent escape") {
              publishedPath = rootSwap ? path.join(moved, "parent", "target") : path.join(moved, "target");
              fsSync.symlinkSync(moved, selected);
            } else {
              fsSync.mkdirSync(selected);
              const child = rootSwap ? "parent" : "target";
              fsSync.renameSync(path.join(moved, child), path.join(selected, child));
            }
          }
        };
        const verifier = vi.spyOn(verification, "verifyAtomicWriteResult").mockImplementation(async (params) => {
          if (params.targetPath !== target) return await verifyPublished(params);
          retainedFd = params.fd;
          expect(fsSync.fstatSync(params.fd).mode & 0o777).toBe(mode);
          expect(fsSync.fstatSync(params.fd).isFile()).toBe(true);
          if (attack === "late hardlink") {
            // Add a link after canonical resolution, while checking the parent.
            vi.spyOn(fsSync, "lstatSync").mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
              if (!injected && String(args[0]) === parent) inject(attack);
              return realLstat(...args);
            }) as typeof fsSync.lstatSync);
          } else if (ioFailure) {
            vi.spyOn(fsSync, "lstatSync").mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
              if (String(args[0]) === target) {
                injected = true;
                throw sentinel;
              }
              return realLstat(...args);
            }) as typeof fsSync.lstatSync);
          } else {
            await inject(attack);
          }
          return await verifyPublished(params);
        });

        const pending = safe[operation]("parent/target", payload, { mode });
        if (attack === "none") {
          await expect(pending).resolves.toBeUndefined();
        } else if (ioFailure) {
          await expect(pending).rejects.toBe(sentinel);
        } else {
          const error = await pending.catch((error: unknown) => error);
          expect(error).toBeInstanceOf(FsSafeError);
          const acceptable = attack === "symlink" ? ["symlink"]
            : attack.includes("hardlink") ? ["hardlink"]
            : attack.includes("escape") ? ["outside-workspace", "path-mismatch", "symlink"]
            : ["path-mismatch"];
          expect(acceptable).toContain((error as FsSafeError).code);
        }
        expect(verifier.mock.calls.filter(([params]) => params.targetPath === target)).toHaveLength(1);
        expect(injected).toBe(true);
        expect(retainedFd).toBeTypeOf("number");
        expectClosed(retainedFd!);
        vi.restoreAllMocks();

        expect((await fs.lstat(publishedPath)).mode & 0o777).toBe(mode);
        await fs.chmod(publishedPath, 0o600);
        expect(await fs.readFile(publishedPath, "utf8")).toBe(payload);
        expect(await fs.readFile(outsideFile, "utf8")).toBe("outside bytes");
        if (attack === "same bytes" || attack === "different bytes") {
          expect((await fs.lstat(target)).mode & 0o777).toBe(mode);
          await fs.chmod(target, 0o600);
          expect(await fs.readFile(target, "utf8")).toBe(attack === "same bytes" ? payload : "raced bytes");
        }
        if (attack === "symlink") expect((await fs.lstat(target)).isSymbolicLink()).toBe(true);
        expect((await fs.readdir(sandbox, { recursive: true })).filter((entry) =>
          entry.endsWith(".tmp") || entry.endsWith(".lock"),
        )).toEqual([]);
      });
    },
  );

  describe.skipIf(unavailable)(
    `publication cleanup: ${backend}`,
    () => {
      it.skipIf(backend !== "native")("surfaces a successful publication's close failure and closes the other native descriptors", async () => {
        const binding = loadWindowsSimulationNative();
        const descriptors: number[] = [];
        const sentinel = Object.assign(new Error("close failed after publication"), { code: "EIO" });
        let retainedFd: number | undefined;
        let closed = false;
        __setNativeLoaderForTest(() => ({
          ...binding,
          closeOwnedFd(fd) {
            binding.closeOwnedFd(fd);
            if (fd === retainedFd) {
              closed = true;
              throw sentinel;
            }
          },
          openBeneath(...args) {
            const opened = binding.openBeneath(...args);
            descriptors.push(opened.fd);
            return opened;
          },
          async createStagedFile(...args) {
            const fd = await binding.createStagedFile!(...args);
            descriptors.push(fd);
            return fd;
          },
        }));
        configureFsSafeNative({ mode: "require" });
        const directory = await tempRoot("fs-safe-mode-native-close-");
        const safe = await root(directory);
        vi.spyOn(verification, "verifyAtomicWriteResult").mockImplementation(async (params) => {
          await verifyPublished(params);
          retainedFd = params.fd;
        });
        await expect(safe.write("target", "payload", { mode: 0 })).rejects.toMatchObject({
          cause: sentinel,
          details: {
            phase: "cleanup", publication: { status: "published", basename: "target" },
            cleanup: { status: "not-needed", resources: "close-failed" },
          },
        });
        expect(closed).toBe(true);
        expect(descriptors).toHaveLength(2);
        for (const fd of descriptors) expectClosed(fd);
        vi.restoreAllMocks();
        const target = path.join(directory, "target");
        await expectPrivatePayload(target);
        expect(await fs.readdir(directory)).toEqual(["target"]);
      });

      it.each(["identity", "unknown identity", "type"])("rechecks fresh fd %s even with unknown Windows pathname identity", async (change) => {
        selectBackend();
        const directory = await tempRoot("fs-safe-mode-fd-stat-");
        const target = path.join(directory, "target");
        const safe = await root(directory);
        let retainedFd: number | undefined;
        let fdChecks = 0;
        let unknownPathChecked = false;
        vi.spyOn(verification, "verifyAtomicWriteResult").mockImplementation(async (params) => {
          if (params.targetPath !== target) return await verifyPublished(params);
          retainedFd = params.fd;
          const realFstat = fsSync.fstatSync.bind(fsSync);
          vi.spyOn(fsSync, "fstatSync").mockImplementation(((...args: Parameters<typeof fsSync.fstatSync>) => {
            const stat = realFstat(...args);
            if (args[0] !== params.fd) return stat;
            if (++fdChecks === 1) return stat;
            return Object.assign(Object.create(stat), change === "identity"
              ? { ino: BigInt(stat.ino) + 1n }
              : change === "unknown identity" ? { dev: 0n, ino: 0n }
                : { isFile: () => false });
          }) as typeof fsSync.fstatSync);
          if (backend === "windows fallback branch") {
            const realLstat = fsSync.lstatSync.bind(fsSync);
            vi.spyOn(fsSync, "lstatSync").mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
              const stat = realLstat(...args);
              if (String(args[0]) !== target) return stat;
              unknownPathChecked = true;
              return Object.assign(Object.create(stat), { dev: 0, ino: 0 });
            }) as typeof fsSync.lstatSync);
          }
          await verifyPublished(params);
        });
        await expect(safe.write("target", "payload", { mode: 0 })).rejects.toMatchObject({
          code: change === "type" ? "not-file" : "path-mismatch",
        });
        expect(fdChecks).toBe(2);
        expect(unknownPathChecked).toBe(backend === "windows fallback branch");
        vi.restoreAllMocks();
        expectClosed(retainedFd!);
        await expectPrivatePayload(target);
        expect(await fs.readdir(directory)).toEqual(["target"]);
      });

      it.each((["write", "create"] as const).flatMap((operation) => [false, true].map((falsy) => ({ operation, falsy }))))(
        "$operation close errors cannot mask a post-publication failure (falsy=$falsy)", async ({ operation, falsy }) => {
        selectBackend();
        const directory = await tempRoot("fs-safe-mode-close-");
        const target = path.join(directory, "target");
        const sentinel = falsy ? undefined : Object.assign(new Error("verification failed"), { code: "EIO" });
        const closeFailure = new Error("close failed after closing");
        let retainedFd: number | undefined;
        let closed = false;
        if (backend === "native") {
          const binding = loadWindowsSimulationNative();
          __setNativeLoaderForTest(() => ({
            ...binding,
            closeOwnedFd(fd) {
              binding.closeOwnedFd(fd);
              if (fd === retainedFd) {
                closed = true;
                throw closeFailure;
              }
            },
          }));
        }
        const safe = await root(directory);
        const handles = trackOpenedHandles();
        vi.spyOn(verification, "verifyAtomicWriteResult").mockImplementation(async (params) => {
          if (params.targetPath !== target) return await verifyPublished(params);
          const { fd } = params;
          retainedFd = fd;
          if (backend !== "native") {
            const handle = handles.find((candidate) => candidate.fd === fd)!;
            const realClose = handle.close.bind(handle);
            vi.spyOn(handle, "close").mockImplementation(async () => {
              await realClose();
              closed = true;
              throw closeFailure;
            });
          }
          throw sentinel;
        });
        const pending = safe[operation]("target", "payload", { mode: 0 });
        if (backend === "native") {
          await expect(pending).rejects.toMatchObject({
            name: "SuppressedError", suppressed: sentinel,
            error: {
              cause: closeFailure,
              details: {
                phase: "cleanup", publication: { status: "published", basename: "target" },
                cleanup: { status: "not-needed", resources: "close-failed" },
              },
            },
          });
        } else {
          await expect(pending).rejects.toBe(sentinel);
        }
        expect(closed).toBe(true);
        expectClosed(retainedFd!);
        expect(handles.every((handle) => handle.fd === -1)).toBe(true);
        vi.restoreAllMocks();
        await expectPrivatePayload(target);
        expect(await fs.readdir(directory)).toEqual(["target"]);
      });
    },
  );
}

describe.skipIf(process.platform === "win32" || !nativeAvailable)("private native publication verification", () => {
  it.each(["resolve", "reject"])("retains its descriptor until an awaited verifier can %s", async (outcome) => {
    configureFsSafeNative({ mode: "require" });
    const directory = await tempRoot("fs-safe-private-verifier-");
    const safe = await root(directory);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const failure = new Error("verification failed after awaiting");
    let retainedFd: number | undefined;
    let completed = false;
    vi.spyOn(verification, "verifyAtomicWriteResult").mockImplementation(async (params) => {
      retainedFd = params.fd;
      await verifyPublished(params);
      entered.resolve();
      await release.promise;
      expect(fsSync.fstatSync(params.fd).mode & 0o777).toBe(0);
      if (outcome === "reject") throw failure;
    });
    const pending = safe.write("target", "payload", { mode: 0 }).then(
      () => { completed = true; return undefined; },
      (error: unknown) => { completed = true; entered.reject(error); return error; },
    );
    try {
      await entered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).toBe(false);
      expect(fsSync.fstatSync(retainedFd!).mode & 0o777).toBe(0);
      expect(await fs.readdir(directory)).toEqual(["target"]);
    } finally {
      release.resolve();
    }
    expect(await pending).toBe(outcome === "reject" ? failure : undefined);
    expectClosed(retainedFd!);
    const target = path.join(directory, "target");
    await expectPrivatePayload(target);
  });

  it.each(["success", ...ioFailures])(
    "retains the separate Windows leaf descriptor for %s verification (branch simulation)",
    async (outcome) => {
      const binding = loadWindowsSimulationNative();
      __setNativeLoaderForTest(() => binding);
      configureFsSafeNative({ mode: "require" });
      Object.defineProperty(process, "platform", { value: "win32" });
      const directory = await tempRoot("fs-safe-windows-native-verifier-");
      const target = path.join(directory, "target");
      const failure = Object.assign(new Error("Windows verification failed"), { code: outcome });
      let retainedFd: number | undefined;
      const pending = runPinnedWriteHelper({
        rootPath: directory, relativeParentPath: "", basename: "target", mkdir: false,
        mode: 0, input: { kind: "buffer", data: "payload" },
        verifyPublished: async (fd, identity, parentGuard) => {
          retainedFd = fd;
          expect(fsSync.fstatSync(fd, { bigint: true })).toMatchObject({ dev: identity.dev, ino: identity.ino });
          expect(fsSync.fstatSync(fd).mode & 0o777).toBe(0);
          expect(parentGuard.stat).toMatchObject({ ino: (await fs.stat(directory, { bigint: true })).ino });
          expect(parentGuard.realPath).toBe(directory);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(fsSync.fstatSync(fd).isFile()).toBe(true);
          if (outcome !== "success") {
            await fs.rename(target, path.join(directory, "published"));
            await fs.writeFile(target, "substitute");
            throw failure;
          }
        },
      });
      if (outcome === "success") await expect(pending).resolves.toHaveProperty("ino");
      else await expect(pending).rejects.toBe(failure);
      expectClosed(retainedFd!);
      const published = outcome === "success" ? target : path.join(directory, "published");
      await expectPrivatePayload(published);
      if (outcome !== "success") expect(await fs.readFile(target, "utf8")).toBe("substitute");
    },
  );
});
