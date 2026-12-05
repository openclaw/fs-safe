import { randomUUID } from "node:crypto";
import { assertExclusiveCreateLeaf } from "./exclusive-create.js";
import fsSync, { type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { readFileHandleBounded } from "./bounded-read.js";
import { createFileHandle } from "./create.js";
import { hasPreservedCreationArtifacts, creationAdmissionFromParent } from "./creation-boundary.js";
import type { AsyncDirectoryGuard } from "./directory-guard.js";
import { syncDirectoryBestEffort } from "./directory-durability.js";
import { FsSafeError } from "./errors.js";
import { sameFileIdentity, sha256Hex, type FileIdentityStat } from "./file-identity.js";
import { syncFileBestEffort } from "./file-sync.js";
import { withAsyncDirectoryGuards } from "./guarded-mutation.js";
import { writePinnedInput } from "./pinned-write-input.js";
import { assertPinnedWriteMode, pinnedWriteModeAssertion, preparePinnedWriteMode } from "./pinned-write-mode.js";
import type { PinnedWriteParams } from "./pinned-write-types.js";
import { publishCopyStage } from "./publish-copy-stage.js";
import { openPublicationHandle } from "./publication-handle.js";
import { resolveReadOpenFlags } from "./read-open-flags.js";
import { cleanupPinnedFilePath, hasErrorCode } from "./file-cleanup.js";
import { assertFinalSymlinkRejected } from "./root-symlink-policy.js";
import { createStagedFileReceipt, settleStagedFile } from "./staged-file-settlement.js";
import type { StagedFileFailureDetails, StagedFilePublication, StagedFileReceipt } from "./staged-file-types.js";
import { getFsSafeTestHooks } from "./test-hooks.js";
import { restoreCopyMetadata } from "./copy-metadata.js";
import { assertRecoveredFile, recoverAfterHiddenRename, shouldPrepareDrvfsRecovery } from "./publication-recovery.js";
import { retainDrvfsParent } from "./drvfs-parent.js";

export async function runPinnedStagedWrite(
  params: PinnedWriteParams,
  parentPath: string,
  parentGuard: AsyncDirectoryGuard<BigIntStats>,
): Promise<FileIdentityStat> {
  const verifyPosixMode = process.platform !== "win32" &&
    (params.verifyPosixMode === true || params.private === true);
  const targetPath = path.join(parentPath, params.basename);
  // Private staging must not consume the destination basename's filename budget.
  const tempPath = path.join(parentPath, `.fs-safe-${randomUUID()}.tmp`);
  const tempFlags =
    fsSync.constants.O_WRONLY |
    fsSync.constants.O_CREAT |
    fsSync.constants.O_EXCL |
    (process.platform !== "win32" && "O_NOFOLLOW" in fsSync.constants
      ? fsSync.constants.O_NOFOLLOW
      : 0);
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let tempIdentity: BigIntStats | undefined;
  let readHandle: FileHandle | undefined;
  let handoffCloseFailure: { error: unknown } | undefined;
  let renamed = false;
  let recoveryParent: ReturnType<typeof retainDrvfsParent> | undefined;
  let recoveryIdentity: BigIntStats | undefined;
  let recoveryContent: Buffer | undefined;
  const completeCreate = params.overwrite === false && params.input.kind !== "file" && params.input.stageBeforePublish === true;
  let receipt: StagedFileReceipt | undefined;
  let publication: StagedFilePublication = Object.freeze({ status: "not-published" });
  let phase: StagedFileFailureDetails["phase"] = "prepare";
  let failure: { error: unknown } | undefined;
  const observePublished = (): BigIntStats | Promise<BigIntStats> => {
    try {
      return fsSync.lstatSync(targetPath, { bigint: true });
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT") || !handle || !recoveryParent) throw error;
      const previous = handle!;
      return (async () => {
        // DrvFS reveals the name only after the operation releases its writer.
        readHandle = await recoverAfterHiddenRename({
          closeWriter: () => { handle = undefined; return previous.close(); },
          parentFd: recoveryParent!.fd,
          reopen: async () => {
            recoveryParent!.assertCurrent();
            const reopened = await openPublicationHandle(targetPath, recoveryIdentity!);
            try {
              assertRecoveredFile(reopened.fd, recoveryIdentity!, recoveryContent);
              recoveryParent!.assertCurrent();
              return reopened;
            } catch (error) { await reopened.close(); throw error; }
          },
        });
        return fsSync.lstatSync(targetPath, { bigint: true });
      })();
    }
  };
  try {
    params.assertBeforeMutation?.();
    assertExclusiveCreateLeaf(tempPath);
    handle = params.private
      ? await createFileHandle(tempPath, {
        private: true, mode: 0o600, assertBeforeMutation: params.assertBeforeMutation,
      }, creationAdmissionFromParent(parentGuard))
      : await fs.open(tempPath, tempFlags, verifyPosixMode ? 0o600 : params.mode);
    let verificationIdentity = fsSync.fstatSync(handle.fd, { bigint: true });
    tempIdentity = verificationIdentity;
    let assertBeforeMutation = params.assertBeforeMutation;
    const assertBeforeWrite = verifyPosixMode
      ? await preparePinnedWriteMode(handle, Number(tempIdentity.mode & 0o7777n), assertBeforeMutation, params.private)
      : assertBeforeMutation;
    if (verifyPosixMode) assertPinnedWriteMode(handle.fd, 0o600, params.private);
    await writePinnedInput(handle, params.input, params.maxBytes, assertBeforeWrite);
    if (verifyPosixMode) assertPinnedWriteMode(handle.fd, 0o600, params.private);
    const tempStat = fsSync.fstatSync(handle.fd, { bigint: true });
    const tempPathStat = fsSync.lstatSync(tempPath, { bigint: true });
    if (tempPathStat.isSymbolicLink() || !sameFileIdentity(tempPathStat, tempStat)) {
      throw new FsSafeError("path-mismatch", "fallback temp path changed during write");
    }
    const expectedTempStat = tempStat;
    fsSync.fchmodSync(handle.fd, params.mode);
    if (params.input.kind === "file") restoreCopyMetadata(handle.fd, params.input.metadata);
    if (verifyPosixMode) {
      assertPinnedWriteMode(handle.fd, params.mode, params.private);
      assertBeforeMutation = pinnedWriteModeAssertion(handle.fd, params.mode, params.assertBeforeMutation, params.private);
    }
    if (params.sync !== false) {
      if (params.strictFileSync) await handle.sync();
      else await syncFileBestEffort(handle);
    }
    if (params.input.kind === "file") await params.input.verifySource();
    if (completeCreate) {
      receipt = createStagedFileReceipt(Object.freeze({
        path: parentGuard.dir,
        realPath: parentGuard.realPath,
        identity: Object.freeze({ dev: parentGuard.stat.dev, ino: parentGuard.stat.ino }),
      }), path.basename(tempPath), fsSync.fstatSync(handle.fd, { bigint: true }));
    }
    let verifiedIdentity: FileIdentityStat = expectedTempStat;
    // Keep unreadable modes supported where Node has no read-free file open.
    const canHandoff = process.platform !== "win32" &&
      ((params.mode & 0o400) !== 0 ||
        ((process.platform === "linux" || process.platform === "android") && (process.arch === "x64" || process.arch === "arm64")));
    if (shouldPrepareDrvfsRecovery(params.allowDrvfsRenameRecovery)) {
      recoveryParent = retainDrvfsParent(parentPath, parentGuard.stat.dev);
      if (recoveryParent) recoveryIdentity = fsSync.fstatSync(handle.fd, { bigint: true });
      if (recoveryParent && params.input.kind === "buffer") recoveryContent = typeof params.input.data === "string"
        ? Buffer.from(params.input.data, params.input.encoding) : Buffer.from(params.input.data);
    }
    phase = "publish";
    await withAsyncDirectoryGuards([parentGuard], async () => {
      assertFinalSymlinkRejected(targetPath, params.rejectFinalSymlink);
      if (params.overwrite === false) {
        await publishCopyStage({
          temporaryPath: tempPath, targetPath, fd: handle!.fd,
          identity: tempIdentity!, parentGuard,
          assertBeforeMutation,
          onPublicationAttempt: () => {
            if (receipt) publication = Object.freeze({ status: "indeterminate", basename: params.basename, overwrite: false });
          },
          onPublished: (identity) => {
            renamed = true;
            if (receipt) publication = Object.freeze({ status: "published", staged: receipt, basename: params.basename, overwrite: false });
            params.onPublished?.(identity);
          },
          afterRename: recoveryParent ? observePublished : undefined,
          beforeTemporaryUnlink: !canHandoff ? undefined : async () => {
            readHandle = await openPublicationHandle(targetPath, expectedTempStat);
            // Keep the destination pinned while closing the stage's NFS dentry.
            const stagedHandle = handle!;
            handle = undefined;
            try { await stagedHandle.close(); }
            catch (error) { handoffCloseFailure = { error }; }
          },
        });
      } else {
        assertBeforeMutation?.();
        await fs.rename(tempPath, targetPath);
        renamed = true;
        params.onPublished?.(verificationIdentity);
      }
      await getFsSafeTestHooks()?.afterPinnedWriteFallbackRename?.(targetPath);
      if (params.sync !== false) await syncDirectoryBestEffort(parentPath);
      const observed = observePublished();
      const targetStat = observed instanceof Promise ? await observed : observed;
      if (targetStat.isSymbolicLink()) {
        throw new FsSafeError("path-mismatch", "fallback target changed during write");
      }
      if (!sameFileIdentity(targetStat, expectedTempStat)) {
        // On filesystems like rclone FUSE, rename(2) can give the destination a
        // different inode from the source temp fd even with zero concurrency. The
        // caller must ensure mutual exclusion before passing "verify-content";
        // fall back to a content hash for this rename-boundary check only.
        if (params.onRenameIdentityMismatch !== "verify-content") {
          throw new FsSafeError("path-mismatch", "fallback target changed during write");
        }
        if (params.input.kind !== "buffer") {
          throw new FsSafeError("path-mismatch", "fallback target changed during write");
        }
        const expectedHash = sha256Hex(params.input.data, params.input.encoding);
        await readHandle?.close();
        readHandle = await fs.open(targetPath, resolveReadOpenFlags());
        const readHandleStat = fsSync.fstatSync(readHandle.fd, { bigint: true });
        const actualHash = sha256Hex(await readFileHandleBounded(readHandle, Infinity));
        if (actualHash !== expectedHash) {
          throw new FsSafeError("path-mismatch", "fallback target changed during write");
        }
        // The content-verified destination, not the old temp inode, is now pinned.
        verificationIdentity = readHandleStat;
        verifiedIdentity = readHandleStat;
      }
    });
    await params.verifyPublished?.((readHandle ?? handle)!.fd, verificationIdentity, parentGuard);
    if (verifyPosixMode) assertPinnedWriteMode((readHandle ?? handle)!.fd, params.mode, params.private);
    return { dev: verifiedIdentity.dev, ino: verifiedIdentity.ino };
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
    const preservedPreparation = params.private && !handle && hasPreservedCreationArtifacts(failure?.error);
    if (completeCreate || preservedPreparation) {
      await settleStagedFile({
        temporaryBasename: path.basename(tempPath), publication, phase, failure,
        cleanup: async () => {
          if (preservedPreparation) return "preserved";
          if (publication.status === "indeterminate") return "preserved";
          if (renamed) {
            return failure?.error instanceof FsSafeError && failure.error.details?.cleanup === "failed"
              ? "failed" : "not-needed";
          }
          return handle ? await cleanupPinnedFilePath({
            pathname: tempPath, handle, identity: tempIdentity, parentGuard, throwOnCleanupError: true,
          }) : "not-needed";
        },
        close: [async () => { await readHandle?.close(); }, async () => {
          await handle?.close();
          if (handoffCloseFailure) throw handoffCloseFailure.error;
        }],
      });
    } else try {
      if (!renamed && handle) {
        await cleanupPinnedFilePath({ pathname: tempPath, handle, identity: tempIdentity, parentGuard });
      }
    } finally {
      await readHandle?.close().catch(() => undefined);
      await handle?.close().catch(() => undefined);
    }
    } finally { recoveryParent?.close(); }
  }
}
