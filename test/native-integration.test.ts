import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectFsSafeError } from "./helpers/security.js";
import { registerNativeCreateContentionTests } from "./helpers/native-create-contention.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { itWin32, useTempDirs } from "./helpers/vitest.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { acquireFileLock } from "../src/file-lock.js";
import { root } from "../src/root.js";
import {
  __resetNativeLoaderForTest,
  __setNativeLoaderForTest,
} from "../src/native.js";
import { publishFileExclusive } from "../src/publish-file.js";
import { runPinnedWriteHelper } from "../src/pinned-write.js";
import { tempWorkspace, tempWorkspaceSync } from "../src/temp.js";

const native = loadTestNative("optional");

const { tempRoot } = useTempDirs();

let contentionFixtureOwnsCleanup = false;

function resetNativeTestState() {
  configureFsSafeNative({ mode: "auto" });
  __resetNativeLoaderForTest();
}

afterEach(() => {
  // A timed-out contention test can still have native writes in flight.
  if (!contentionFixtureOwnsCleanup) resetNativeTestState();
});

async function configuredRoot(
  mode: "off" | "require",
  suffix: string,
): Promise<string> {
  if (mode === "require") __setNativeLoaderForTest(() => native!);
  configureFsSafeNative({ mode });
  return await tempRoot(`fs-safe-${mode}-${suffix}-`);
}

function pinnedWrite(rootPath: string, relativeParentPath = "") {
  return { rootPath, relativeParentPath, basename: "value", mkdir: false, mode: 0o600, overwrite: false };
}

function observeRename(operation: "renameNoReplace" | "renameReplace") {
  const method = process.platform === "win32" ? operation : `${operation}Async` as const;
  const rename = vi.fn((...args: Parameters<NonNullable<typeof native>["renameReplace"]>) =>
    native![method]!(...args));
  __setNativeLoaderForTest(() => ({ ...native!, [method]: rename }));
  configureFsSafeNative({ mode: "require" });
  return rename;
}

function observeExclusiveOpens(denials: number) {
  const paths: string[] = [];
  __setNativeLoaderForTest(() => ({
    ...native!,
    openBeneath(rootFd, relPath, flags) {
      if (flags & fsSync.constants.O_EXCL) {
        paths.push(relPath);
        // The binding leaves the full path for the TypeScript boundary to attach.
        if (paths.length <= denials) {
          throw Object.assign(new Error("open relative path failed with Windows error 5"), { code: "EPERM" });
        }
      }
      return native!.openBeneath(rootFd, relPath, flags);
    },
  }));
  configureFsSafeNative({ mode: "require" });
  return paths;
}

describe.runIf(native)("native filesystem primitives", () => {
  it.each(["async", "sync"] as const)("removes an unchanged %s workspace in native require mode", async (variant) => {
    const rootDir = await configuredRoot("require", "workspace");
    const options = { rootDir, prefix: "workspace-" };
    const workspace = variant === "async" ? await tempWorkspace(options) : tempWorkspaceSync(options);
    await fs.writeFile(path.join(workspace.dir, "owned.txt"), "owned");
    expect(await workspace.cleanup()).toBe("removed");
    expect(await workspace.cleanup()).toBe("missing");
    expect(await fs.readdir(rootDir)).toEqual([]);
  });

  it("opens beneath a directory descriptor and reports containment and fd identity", async () => {
    const root = await tempRoot("fs-safe-native-open-");
    await fs.mkdir(path.join(root, "nested"));
    await fs.writeFile(path.join(root, "nested", "value"), "ok");
    const rootFd = fsSync.openSync(root, fsSync.constants.O_RDONLY);
    try {
      const opened = native!.openBeneath(rootFd, "nested/value", fsSync.constants.O_RDONLY);
      expect(opened.containment).toBe(
        process.platform === "linux" && process.env.FS_SAFE_TEST_NO_OPENAT2 !== "1"
          ? "kernel-atomic" : "best-effort",
      );
      try {
        expect(fsSync.fstatSync(opened.fd).size).toBe(2);
        expect(fsSync.fstatSync(opened.fd).isFile()).toBe(true);
      } finally {
        native!.closeOwnedFd(opened.fd);
      }
      expect(() => native!.openBeneath(rootFd, "../outside", fsSync.constants.O_RDONLY)).toThrow();
    } finally {
      fsSync.closeSync(rootFd);
    }
  });

  it("maps no-replace collisions to EEXIST without changing either file", async () => {
    const root = await tempRoot("fs-safe-native-rename-");
    await fs.writeFile(path.join(root, "source"), "source");
    await fs.writeFile(path.join(root, "target"), "target");
    const rootFd = fsSync.openSync(root, fsSync.constants.O_RDONLY);
    try {
      expect(() => native!.renameNoReplace(rootFd, "source", rootFd, "target")).toThrowError(
        expect.objectContaining({ code: "EEXIST" }),
      );
    } finally {
      fsSync.closeSync(rootFd);
    }
    await expect(fs.readFile(path.join(root, "source"), "utf8")).resolves.toBe("source");
    await expect(fs.readFile(path.join(root, "target"), "utf8")).resolves.toBe("target");
  });

  it("replaces an existing target by descriptor-relative native rename", async () => {
    const root = await tempRoot("fs-safe-native-rename-replace-");
    await fs.writeFile(path.join(root, "source"), "source");
    await fs.writeFile(path.join(root, "target"), "target");
    const rootFd = fsSync.openSync(root, fsSync.constants.O_RDONLY);
    try {
      native!.renameReplace(rootFd, "source", rootFd, "target");
    } finally {
      fsSync.closeSync(rootFd);
    }
    await expect(fs.lstat(path.join(root, "source"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(path.join(root, "target"), "utf8")).resolves.toBe("source");
  });

  it("renames directories without replacement and preserves existing destinations", async () => {
    const root = await tempRoot("fs-safe-native-directory-rename-");
    await fs.mkdir(path.join(root, "source"));
    await fs.writeFile(path.join(root, "source", "owned.txt"), "owned");
    await fs.mkdir(path.join(root, "target"));
    await fs.writeFile(path.join(root, "target", "keep.txt"), "keep");
    await fs.mkdir(path.join(root, "empty"));
    const rootFd = fsSync.openSync(root, fsSync.constants.O_RDONLY);
    try {
      for (const target of ["target", "empty"]) {
        expect(() => native!.renameNoReplace(rootFd, "source", rootFd, target)).toThrowError(
          expect.objectContaining({ code: "EEXIST" }),
        );
      }
      expect(await fs.readFile(path.join(root, "source", "owned.txt"), "utf8")).toBe("owned");
      expect(await fs.readFile(path.join(root, "target", "keep.txt"), "utf8")).toBe("keep");
      expect(await fs.readdir(path.join(root, "empty"))).toEqual([]);
      native!.renameNoReplace(rootFd, "source", rootFd, "quarantine");
      await expect(fs.lstat(path.join(root, "source"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(path.join(root, "quarantine", "owned.txt"), "utf8")).toBe("owned");
      native!.renameReplace(rootFd, "quarantine", rootFd, "renamed");
      await expect(fs.lstat(path.join(root, "quarantine"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(path.join(root, "renamed", "owned.txt"), "utf8")).toBe("owned");
      expect(() => native!.linkBeneath(rootFd, "renamed", rootFd, "hardlink")).toThrow();
      await expect(fs.lstat(path.join(root, "hardlink"))).rejects.toMatchObject({ code: "ENOENT" });
      if (process.platform === "win32") {
        console.log(JSON.stringify({
          proof: "windows-native-directory-rename",
          directoryNoReplace: "renamed",
          directoryReplace: "renamed",
          emptyDestination: "preserved",
          nonemptyDestination: "preserved",
          directoryHardlink: "rejected",
        }));
      }
    } finally {
      fsSync.closeSync(rootFd);
    }
  });

  itWin32("rejects junction sources for both native rename variants", async () => {
    const root = await tempRoot("fs-safe-native-rename-junction-");
    await fs.mkdir(path.join(root, "real"));
    await fs.writeFile(path.join(root, "real", "keep.txt"), "keep");
    await fs.symlink(path.join(root, "real"), path.join(root, "alias"), "junction");
    const rootFd = fsSync.openSync(root, fsSync.constants.O_RDONLY);
    try {
      for (const rename of [native!.renameNoReplace, native!.renameReplace]) {
        expect(() => rename(rootFd, "alias", rootFd, "renamed")).toThrow();
      }
      expect((await fs.lstat(path.join(root, "alias"))).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(path.join(root, "real", "keep.txt"), "utf8")).toBe("keep");
      await expect(fs.lstat(path.join(root, "renamed"))).rejects.toMatchObject({ code: "ENOENT" });
      console.log(JSON.stringify({
        proof: "windows-native-directory-rename",
        junctionNoReplace: "rejected",
        junctionReplace: "rejected",
        junctionPreserved: true,
      }));
    } finally {
      fsSync.closeSync(rootFd);
    }
  });

  itWin32("rejects reparse-point directory components", async () => {
    const root = await tempRoot("fs-safe-native-reparse-");
    const real = path.join(root, "real");
    await fs.mkdir(real);
    await fs.writeFile(path.join(real, "value"), "ok");
    await fs.symlink(real, path.join(root, "alias"), "junction");
    const rootFd = fsSync.openSync(root, fsSync.constants.O_RDONLY);
    try {
      expect(() => native!.openBeneath(rootFd, "alias/value", fsSync.constants.O_RDONLY))
        .toThrow();
    } finally {
      fsSync.closeSync(rootFd);
    }
  });

  it("uses native no-replace commits for create-only pinned writes", async () => {
    const rename = observeRename("renameNoReplace");
    const directory = await tempRoot("fs-safe-native-write-");
    await runPinnedWriteHelper({
      ...pinnedWrite(directory, "nested"),
      mkdir: true,
      input: { kind: "buffer", data: "native" },
    });
    expect(rename).toHaveBeenCalledOnce();
    await expect(fs.readFile(path.join(directory, "nested/value"), "utf8")).resolves.toBe("native");
    await expect(
      runPinnedWriteHelper({
        ...pinnedWrite(directory, "nested"),
        mkdir: true,
        input: { kind: "buffer", data: "second" },
      }),
    ).rejects.toMatchObject({ code: "EEXIST" });
  });

  it.each(["off", "require"] as const)(
    "rejects a create-only collision before consuming the input stream in %s mode",
    async (mode) => {
      const directory = await configuredRoot(mode, "collision-stream");
      await fs.writeFile(path.join(directory, "value"), "original");
      let consumed = false;
      const stream = Readable.from((async function* () {
        consumed = true;
        yield "replacement";
      })());

      await expect(
        runPinnedWriteHelper({
          ...pinnedWrite(directory),
          input: { kind: "stream", stream },
        }),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(consumed).toBe(false);
      await expect(fs.readFile(path.join(directory, "value"), "utf8")).resolves.toBe(
        "original",
      );
    },
  );

  it.runIf(process.platform !== "win32").each(["off", "require"] as const)(
    "preserves an explicit zero file mode in %s mode",
    async (mode) => {
      const directory = await configuredRoot(mode, "zero-mode");

      await runPinnedWriteHelper({
        ...pinnedWrite(directory),
        mode: 0o000,
        input: { kind: "buffer", data: "private" },
      });

      expect((await fs.stat(path.join(directory, "value"))).mode & 0o777).toBe(0o000);
    },
  );

  it.each(["off", "require"] as const)(
    "removes partial output when a streamed write exceeds its limit in %s mode",
    async (mode) => {
      const directory = await configuredRoot(mode, "stream-limit");
      const stream = Readable.from([Buffer.from("12"), Buffer.from("34")]);

      await expect(
        runPinnedWriteHelper({
          ...pinnedWrite(directory),
          maxBytes: 3,
          input: { kind: "stream", stream },
        }),
      ).rejects.toMatchObject({ code: "too-large" });
      await expect(fs.readdir(directory)).resolves.toEqual([]);
    },
  );

  registerNativeCreateContentionTests(native!, (owned) => {
    contentionFixtureOwnsCleanup = owned;
  }, resetNativeTestState);

  it("uses the native transaction for root-level pinned writes", async () => {
    const directory = await configuredRoot("require", "root-write");
    await runPinnedWriteHelper({
      ...pinnedWrite(directory),
      mkdir: true,
      input: { kind: "buffer", data: "native-root" },
    });
    await expect(fs.readFile(path.join(directory, "value"), "utf8")).resolves.toBe(
      "native-root",
    );
  });

  it("uses native replace commits for overwrite pinned writes", async () => {
    const rename = observeRename("renameReplace");
    const directory = await tempRoot("fs-safe-native-overwrite-");
    await fs.mkdir(path.join(directory, "nested"));
    await fs.writeFile(path.join(directory, "nested/value"), "old");
    await runPinnedWriteHelper({
      ...pinnedWrite(directory, "nested"),
      mkdir: true,
      overwrite: true,
      input: { kind: "buffer", data: "new" },
    });
    expect(rename).toHaveBeenCalledOnce();
    await expect(fs.readFile(path.join(directory, "nested/value"), "utf8")).resolves.toBe("new");
  });

  it("rejects native writes when the expected root identity does not match", async () => {
    const directory = await configuredRoot("require", "identity");
    const identity = await fs.lstat(directory);
    await expectFsSafeError(runPinnedWriteHelper({
      ...pinnedWrite(directory),
      input: { kind: "buffer", data: "value" },
      rootIdentity: { dev: identity.dev + 1, ino: identity.ino },
    }), "path-mismatch");
  });

  it("creates sidecar locks through native exclusive open", async () => {
    const paths = observeExclusiveOpens(0);
    const directory = await tempRoot("fs-safe-native-lock-");
    const targetPath = path.join(directory, "state.json");
    await using lock = await acquireFileLock(targetPath, { payload: () => ({ pid: process.pid }) });
    expect(paths).toHaveLength(1);
    await expect(lock.verifyStillHeld()).resolves.toBe(true);
  });

  itWin32("retries a path-tagged native exclusive-open denial", async () => {
    const paths = observeExclusiveOpens(1);
    const directory = await fs.realpath(await tempRoot("fs-safe-native-lock-denial-"));
    const targetPath = path.join(directory, "state.json");
    await using lock = await acquireFileLock(targetPath, {
      retry: { minTimeout: 1, maxTimeout: 2 },
      payload: () => ({ pid: process.pid }),
    });
    expect(paths).toHaveLength(2);
    await expect(lock.verifyStillHeld()).resolves.toBe(true);
  });

  itWin32("preserves a native exclusive-open denial after the bounded retry budget", async () => {
    const paths = observeExclusiveOpens(Infinity);
    const directory = await fs.realpath(await tempRoot("fs-safe-native-lock-permission-"));
    const targetPath = path.join(directory, "state.json");
    const error = await acquireFileLock(targetPath, {
      // Exercise the denial-count cap without an elapsed deadline.
      timeoutMs: Number.POSITIVE_INFINITY,
      retry: { retries: 20, minTimeout: 1, maxTimeout: 1 },
      payload: () => ({ pid: process.pid }),
    }).catch(error => error);
    expect(error).toMatchObject({
      code: "EPERM",
      path: path.join(directory, paths.at(-1)!),
      message: "open relative path failed with Windows error 5",
    });
    expect(paths).toHaveLength(9);
  }, 30_000);

  itWin32("removes the published owner when native retention rejects", async () => {
    const failure = new Error("retention rejected");
    __setNativeLoaderForTest(() => ({ ...native!, retainWindowsSidecar() { throw failure; } }));
    configureFsSafeNative({ mode: "require" });
    const directory = await tempRoot("fs-safe-native-retention-cleanup-");
    const target = path.join(directory, "state");
    const lockRoot = await root(directory);
    await expect(acquireFileLock(target, { lockRoot, payload: () => ({ owner: "creator" }) })).rejects.toBe(failure);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it("publishes by native rename without replacing an existing target", async () => {
    const directory = await configuredRoot("require", "publish");
    const sourcePath = path.join(directory, "source");
    const targetPath = path.join(directory, "target");
    await fs.writeFile(sourcePath, "content");
    const result = await publishFileExclusive({
      sourcePath,
      targetPath,
      strategy: "rename-noreplace",
    });
    expect(result.method).toBe("rename-noreplace");
    await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("content");
    await expect(fs.lstat(sourcePath)).rejects.toMatchObject({ code: "ENOENT" });

    await fs.writeFile(sourcePath, "second");
    await expect(
      publishFileExclusive({ sourcePath, targetPath, strategy: "rename-noreplace" }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    await expect(fs.readFile(sourcePath, "utf8")).resolves.toBe("second");
    await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("content");
  });
});
