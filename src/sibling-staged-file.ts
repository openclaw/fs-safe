import { darwinFlush, syncFileBestEffort } from "./file-sync.js";
import fsSync, { type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { assertExclusiveCreateLeaf } from "./exclusive-create.js";
import {
  type AsyncDirectoryGuard,
  assertDirectoryIdentitySync,
  createAsyncDirectoryGuard,
} from "./directory-guard.js";
import { pinDirectoryForSync, syncDirectoryBestEffort } from "./directory-durability.js";
import { isWindowsReservedDeviceName } from "./device-path.js";
import { FsSafeError } from "./errors.js";
import { retainDrvfsParent } from "./drvfs-parent.js";
import { sha256FileSync } from "./file-hash.js";
import { hasErrorCode } from "./file-cleanup.js";
import { assertRecoveredFile, recoverAfterHiddenRename, shouldPrepareDrvfsRecovery } from "./publication-recovery.js";
import { getNativeBinding } from "./native.js";
import { isFsSafeNativeRequired } from "./native-config.js";
import { cachedNoReplaceDevice, isNoReplaceUnavailable } from "./native-noreplace.js";
import {
  handoffPrivateProducerFile,
  type PrivateProducerHandoff,
} from "./private-producer-handoff.js";
import { resolveReadOpenFlags } from "./read-open-flags.js";
import { rootFromDirectoryGuard } from "./root-impl.js";
import { admitPathInsideRoot } from "./root-boundary.js";
import { inspectFileIdentitySync } from "./strict-file-identity.js";
import { registerTempPathForExit, type TempPathRegistration } from "./temp-cleanup.js";
import { createOwnedTempFile } from "./temp-target.js";
import { serializePathWrite } from "./write-queue.js";
import {
  assertNoWindowsPathAlias,
  resolvePathPreservingWindowsRoot,
} from "./windows-path-alias.js";

const INVALID_CALLBACK_COMPONENT_CHARACTERS = /[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/u;

function resolveCallbackTempDirectory(workspaceDir: string): string {
  assertNoWindowsPathAlias(workspaceDir, "filesystem", "sibling temp parent uses a Windows filesystem namespace alias");
  const dir = resolvePathPreservingWindowsRoot(workspaceDir);
  assertNoWindowsPathAlias(dir, "filesystem", "sibling temp parent uses a Windows filesystem namespace alias");
  return dir;
}

export function resolveCallbackTempPath(workspaceDir: string, component: string): string {
  const dir = resolveCallbackTempDirectory(workspaceDir);
  if (
    typeof component !== "string" ||
    component === "" ||
    component === "." ||
    component === ".." ||
    INVALID_CALLBACK_COMPONENT_CHARACTERS.test(component) ||
    component.endsWith(".") ||
    component.endsWith(" ") ||
    isWindowsReservedDeviceName(component)
  ) {
    throw new FsSafeError("invalid-path", "callback temp name must be one path component");
  }
  const joined = path.join(dir, component);
  assertNoWindowsPathAlias(joined, "filesystem", "sibling temp path uses a Windows filesystem namespace alias");
  if (path.dirname(joined) !== dir) {
    throw new FsSafeError("invalid-path", "callback temp path must be a direct workspace child");
  }
  return joined;
}

function assertRegularFile(stat: BigIntStats): void {
  if (stat.isSymbolicLink()) {
    throw new FsSafeError("symlink", "symlink sibling temp not allowed");
  }
  if (!stat.isFile()) {
    throw new FsSafeError("not-file", "sibling temp must be a regular file");
  }
  if (stat.nlink !== 1n) {
    throw new FsSafeError("hardlink", "sibling temp must have exactly one link");
  }
}

function inspectStage(inspect: () => BigIntStats, expected?: BigIntStats) {
  return inspectFileIdentitySync(() => {
    const stat = inspect();
    assertRegularFile(stat);
    return stat;
  }, expected);
}

type IsolatedProducerResult<T> = {
  cleanupWorkspace: () => Promise<void>;
  handoff?: PrivateProducerHandoff;
  result: T;
};

function aggregateErrors(errors: readonly unknown[], message: string): unknown {
  if (errors.length === 1) return errors[0];
  return new AggregateError(errors, message);
}

// Own the workspace before the producer can leave partial output. The finished
// file still enters the ordinary sibling admission and publication lifecycle.
async function writeIsolatedProducer<T>(params: {
  tempPath: string;
  write: (tempPath: string) => Promise<T>;
  writeReceiver: unknown;
  parentGuard: AsyncDirectoryGuard<BigIntStats>;
  assertParent: () => void;
  syncTempFile: boolean;
}): Promise<IsolatedProducerResult<T>> {
  const { tempPath, write, writeReceiver, parentGuard, assertParent, syncTempFile } = params;
  assertParent();
  const targetRoot = rootFromDirectoryGuard(parentGuard);
  // Select the handoff before invoking the producer. Missing required native
  // support must not leave producer output behind as a discovery side effect.
  const native = getNativeBinding("openBeneath", "renameNoReplace");
  const cleanupErrors: unknown[] = [];
  const { target, identity } = await createOwnedTempFile({
    rootDir: targetRoot.rootReal,
    prefix: "fs-safe-output",
    fileName: path.basename(tempPath),
    onCleanupError: (error) => cleanupErrors.push(error),
  });
  let cleanupStarted = false;
  const cleanupWorkspace = async () => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    try {
      await target.cleanup();
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length > 0) {
      throw aggregateErrors(cleanupErrors, "isolated producer workspace cleanup failed");
    }
  };
  const assertWorkspace = () => {
    assertDirectoryIdentitySync(target.dir, { ...identity, realPath: target.dir });
  };
  const assertCurrent = () => {
    assertParent();
    assertWorkspace();
  };
  try {
    const producerPath = resolveCallbackTempPath(target.dir, path.basename(target.path));
    assertCurrent();
    const result = await Reflect.apply(write, writeReceiver, [producerPath]);
    assertCurrent();
    if (native) {
      try {
        const cached = cachedNoReplaceDevice(native, parentGuard.stat.dev, "producer handoff");
        if (cached) throw cached;
        await targetRoot.move(
          path.relative(targetRoot.rootReal, producerPath),
          path.basename(tempPath),
          { assertBeforeMutation: assertCurrent },
        );
        return { cleanupWorkspace, result };
      } catch (error) {
        if (isFsSafeNativeRequired() || !isNoReplaceUnavailable(error)) throw error;
        assertCurrent();
      }
    }
    const handoff = await handoffPrivateProducerFile({
      sourcePath: producerPath,
      targetPath: tempPath,
      assertSourceParent: assertWorkspace,
      assertTargetParent: assertParent,
      readWrite: syncTempFile,
    });
    return { cleanupWorkspace, handoff, result };
  } catch (error) {
    try {
      await cleanupWorkspace();
    } catch (cleanupError) {
      const combined = new AggregateError(
        [error, cleanupError],
        "isolated producer operation and workspace cleanup failed",
      );
      if (isNoReplaceUnavailable(error)) throw new FsSafeError(error.code, error.message, { cause: combined });
      throw combined;
    }
    throw error;
  }
}

// Callback paths are not owned until all three admission observations agree.
// Keep one descriptor and one exact identity through mode, sync, rename and cleanup.
// Read/write access is needed only when the caller requests file synchronization.
export async function writeCallbackSibling<T>(params: {
  tempDir: string;
  tempName: string;
  rootBoundary?: AsyncDirectoryGuard<BigIntStats>;
  write: (tempPath: string) => Promise<T>;
  producerIsolation?: "private-directory";
  resolveFinalPath: (result: T) => string;
  mode?: number;
  /** Preserve the caller's historical best-effort mode behavior. */
  ignoreModeError?: boolean;
  maxBytes?: number;
  syncTempFile: boolean;
  syncParentDir: boolean;
  allowDrvfsRenameRecovery?: boolean;
}): Promise<{ filePath: string; result: T }> {
  const parent = resolveCallbackTempDirectory(params.tempDir);
  const tempPath = resolveCallbackTempPath(parent, params.tempName);
  const write = params.write;
  const producerIsolation = params.producerIsolation;
  const resolveFinalPath = params.resolveFinalPath;
  const mode = params.mode;
  const ignoreModeError = params.ignoreModeError;
  const maxBytes = params.maxBytes;
  const syncTempFile = params.syncTempFile;
  const syncParentDir = params.syncParentDir;
  const allowDrvfsRenameRecovery = params.allowDrvfsRenameRecovery === true;
  const rootBoundary = params.rootBoundary;
  const guard = await createAsyncDirectoryGuard(parent, { bigint: true });
  const assertParent = () => {
    assertDirectoryIdentitySync(parent, {
      dev: guard.stat.dev, ino: guard.stat.ino, realPath: guard.realPath,
    });
    if (rootBoundary) {
      assertDirectoryIdentitySync(rootBoundary.dir, {
        dev: rootBoundary.stat.dev, ino: rootBoundary.stat.ino, realPath: rootBoundary.realPath,
      });
      if (!admitPathInsideRoot({
        rootPath: rootBoundary.realPath, candidatePath: guard.realPath, rootIdentity: rootBoundary.stat,
      })) throw new FsSafeError("outside-workspace", "sibling parent resolves outside the root");
    }
  };
  let recoveryParent: ReturnType<typeof retainDrvfsParent> | undefined;
  let recoveryIdentity: BigIntStats | undefined;
  let recoveryHash: string | undefined;
  let handle: FileHandle | undefined;
  let identity: BigIntStats | undefined;
  let unregister: TempPathRegistration | undefined;
  let cleanupWorkspace: (() => Promise<void>) | undefined;
  let renamed = false;
  let failure: { error: unknown } | undefined;
  const inspectPath = (pathname: string, expected?: BigIntStats) =>
    inspectStage(() => fsSync.lstatSync(pathname, { bigint: true }), expected);
  const assertCurrent = (pathname: string) => {
    assertParent();
    const opened = handle ? inspectStage(() => fsSync.fstatSync(handle!.fd, { bigint: true }), identity) : identity!;
    const current = inspectPath(pathname, opened);
    if (
      maxBytes !== undefined &&
      (opened.size > maxBytes || current.size > maxBytes)
    ) {
      throw new FsSafeError("too-large", `sibling temp exceeds maxBytes (${maxBytes})`);
    }
  };

  try {
    if (rootBoundary) assertParent();
    let result: T;
    if (producerIsolation === "private-directory") {
      const isolated = await writeIsolatedProducer({
          tempPath: tempPath,
          write,
          writeReceiver: params,
          parentGuard: guard,
          syncTempFile: syncTempFile,
          assertParent,
        });
      result = isolated.result;
      cleanupWorkspace = isolated.cleanupWorkspace;
      if (isolated.handoff) {
        handle = isolated.handoff.handle;
        identity = isolated.handoff.identity;
        unregister = isolated.handoff.unregister;
      }
    } else {
      assertExclusiveCreateLeaf(tempPath);
      result = await Reflect.apply(write, params, [tempPath]);
    }
    assertParent();
    let expected = identity;
    if (!handle) {
      expected = inspectPath(tempPath);
      try {
        // No create/truncate flags; O_NONBLOCK also bounds a FIFO swap during open.
        const access = syncTempFile ? fsSync.constants.O_RDWR : fsSync.constants.O_RDONLY;
        handle = await fs.open(tempPath, access | resolveReadOpenFlags());
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ELOOP") {
          throw new FsSafeError("symlink", "symlink sibling temp not allowed", { cause: error });
        }
        throw error;
      }
    }
    const opened = inspectStage(() => fsSync.fstatSync(handle!.fd, { bigint: true }), expected);
    inspectPath(tempPath, opened);
    if (!identity) {
      identity = opened;
      unregister = registerTempPathForExit(tempPath, { identity, singleLinkFile: true });
    }
    assertParent();
    if (cleanupWorkspace) {
      const cleanup = cleanupWorkspace;
      cleanupWorkspace = undefined;
      await cleanup();
    }

    const rawFilePath = Reflect.apply(resolveFinalPath, params, [result]);
    assertNoWindowsPathAlias(rawFilePath, "filesystem", "final path uses a Windows filesystem namespace alias");
    const filePath = path.resolve(rawFilePath);
    assertNoWindowsPathAlias(filePath, "filesystem", "final path uses a Windows filesystem namespace alias");
    if (path.dirname(filePath) !== parent) {
      throw new Error("Final path must be in the sibling temp directory.");
    }
    if (filePath === tempPath) {
      throw new FsSafeError("invalid-path", "final path must differ from the sibling temp path");
    }
    await serializePathWrite(filePath, async () => {
      assertCurrent(tempPath);
      if (mode !== undefined) {
        try {
          await handle!.chmod(mode);
        } catch (error) {
          if (!ignoreModeError) throw error;
        }
        assertCurrent(tempPath);
      }
      const flush = syncTempFile && syncParentDir ? darwinFlush()?.async : undefined;
      if (syncTempFile) {
        await syncFileBestEffort(flush ? handle!.fd : handle!, flush);
        assertCurrent(tempPath);
      }
      if (shouldPrepareDrvfsRecovery(allowDrvfsRenameRecovery)) {
        recoveryParent = retainDrvfsParent(parent, guard.stat.dev);
        if (recoveryParent) {
          recoveryIdentity = fsSync.fstatSync(handle!.fd, { bigint: true });
          recoveryHash = sha256FileSync(handle!.fd, { maxBytes }).digest;
        }
      }
      await fs.rename(tempPath, filePath);
      // A later verification failure never authorizes rollback of the final name.
      renamed = true;
      unregister!();
      let recoveredHandle: FileHandle | undefined;
      let settled = false;
      try {
        assertCurrent(filePath);
      } catch (error) {
        if (!hasErrorCode(error, "ENOENT") || !recoveryParent) throw error;
        // Keep the recovered descriptor through parent synchronization and final admission.
        const assertPublishedCurrent = (reopened: FileHandle) => {
          assertParent();
          recoveryParent!.assertCurrent();
          assertRecoveredFile(reopened.fd, recoveryIdentity!);
          if (sha256FileSync(reopened.fd, { maxBytes }).digest !== recoveryHash) {
            throw new FsSafeError("path-mismatch", "sibling content changed during DrvFS recovery");
          }
          const opened = inspectStage(() => fsSync.fstatSync(reopened.fd, { bigint: true }), identity);
          const current = inspectPath(filePath, opened);
          if (maxBytes !== undefined && (opened.size > maxBytes || current.size > maxBytes)) {
            throw new FsSafeError("too-large", `sibling temp exceeds maxBytes (${maxBytes})`);
          }
        };
        const previous = handle!;
        handle = undefined;
        try {
          recoveredHandle = await recoverAfterHiddenRename({
            closeWriter: () => previous.close(),
            parentFd: recoveryParent!.fd,
            reopen: async () => {
              const reopened = await fs.open(filePath, resolveReadOpenFlags());
              try {
                assertPublishedCurrent(reopened);
                return reopened;
              } catch (verifyError) {
                await reopened.close().catch(() => undefined);
                throw verifyError;
              }
            },
            retain: async (reopened) => {
              if (syncParentDir) await syncDirectoryBestEffort(parent);
              assertPublishedCurrent(reopened);
            },
            dispose: async (reopened) => { await reopened.close().catch(() => undefined); },
          });
        } catch (error) {
          // Reclaim the writer if recovery failed before closing it; a
          // second close on an already-closed handle is swallowed.
          await previous.close().catch(() => undefined);
          throw error;
        }
        settled = true;
      }
      try {
        if (syncParentDir && !settled) {
          if (flush) {
            let drained = false;
            try {
              const pinned = await pinDirectoryForSync(parent, {}, async fd => {
                drained = await flush(fd, true) && fsSync.fstatSync(fd, { bigint: true }).dev === opened.dev;
              });
              try { await pinned.sync(); } finally { await pinned.close(); }
            } catch { /* Parent sync remains best effort. */ }
            if (!drained) await syncFileBestEffort(handle!.fd, flush, true);
          } else await syncDirectoryBestEffort(parent);
          assertCurrent(filePath);
        }
      } finally {
        await recoveredHandle?.close().catch(() => undefined);
      }
    });
    return { filePath, result };
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    const settlementErrors: unknown[] = [];
    try { recoveryParent?.close(); } catch (error) { settlementErrors.push(error); }
    if (cleanupWorkspace) {
      try {
        await cleanupWorkspace();
      } catch (error) {
        settlementErrors.push(error);
      }
    }
    try {
      if (!renamed && identity) {
        try {
          assertParent();
          inspectStage(() => fsSync.fstatSync(handle!.fd, { bigint: true }), identity);
          inspectPath(tempPath, identity);
          await fs.unlink(tempPath);
          unregister?.();
        } catch (error) {
          // Preserve observed substitutes; retry only operational cleanup failures.
          if (error instanceof FsSafeError || (error as NodeJS.ErrnoException)?.code === "ENOENT") {
            unregister?.();
          }
        }
      }
    } finally {
      try {
        await handle?.close();
      } catch (error) {
        settlementErrors.push(error);
      }
      if (settlementErrors.length > 0) {
        if (failure) {
          throw new AggregateError(
            [failure.error, ...settlementErrors],
            "sibling publication and settlement failed",
          );
        }
        throw aggregateErrors(settlementErrors, "sibling publication settlement failed");
      }
    }
  }
}
