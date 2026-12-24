import { randomUUID } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { rejectPrivateDirectoryPreservation } from "./directory-mode-options.js";
import { darwinFlush } from "./file-sync.js";
import { syncDirectoryDescriptorSync } from "./directory-durability.js";
import { createDirectoryReceiptFromIdentity } from "./directory-receipt.js";
import { FsSafeError } from "./errors.js";
import {
  ensureParentSync,
  ensureStoreDirectorySync,
  type SyncParentGuard,
} from "./file-store-boundary.js";
import { assertSyncStoreDirectoryReceipt } from "./file-store-sync-directory.js";
import { isPathInside } from "./path.js";
import { resolveReadOpenFlags } from "./read-open-flags.js";
import { writeTempFile } from "./replace-file-descriptor.js";
import { AtomicIo, runSync } from "./atomic-io.js";
import { AtomicTempOwner, type AtomicTempFailure } from "./replace-file-temp-owner.js";
import { errorCauseOptions } from "./root-errors.js";
import { inspectFileIdentitySync } from "./strict-file-identity.js";
import { getFsSafeTestHooks } from "./test-hooks.js";
import { hasErrorCode } from "./file-cleanup.js";

function verifyStoreFile(fd: number, expected: BigIntStats, filePath: string): void {
  const assertFile = (stat: BigIntStats, allowUnknown = false): boolean => {
    const unknown = allowUnknown && process.platform === "win32" && (stat.dev === 0n || stat.ino === 0n);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n ||
      (stat.dev !== expected.dev && !(unknown && stat.dev === 0n)) ||
      (stat.ino !== expected.ino && !(unknown && stat.ino === 0n))) {
      throw new FsSafeError("path-mismatch", "store file changed during write");
    }
    return unknown;
  };
  const assertDescriptor = (descriptor: number) => {
    assertFile(inspectFileIdentitySync(() => fs.fstatSync(descriptor, { bigint: true }), expected));
  };
  assertDescriptor(fd);
  if (assertFile(fs.lstatSync(filePath, { bigint: true }), true)) {
    // A Windows pathname can have opaque metadata even while the retained writer is known.
    // Reopen for identity only; equal content cannot establish that publication kept its file.
    const reopened = fs.openSync(filePath, resolveReadOpenFlags());
    try {
      assertDescriptor(reopened);
      assertFile(fs.lstatSync(filePath, { bigint: true }), true);
      assertDescriptor(reopened);
    } finally {
      fs.closeSync(reopened);
    }
  }
  assertDescriptor(fd);
}

export function writeFileSyncAtomic(params: {
  rootDir: string;
  filePath: string;
  content: string | Uint8Array;
  privateMode: boolean;
  allowDrvfsRenameRecovery?: boolean;
  durable: boolean;
  dirMode: number | "preserve";
  mode: number;
}): string {
  const filePath = path.resolve(params.filePath);
  if (!isPathInside(params.rootDir, filePath)) {
    throw new FsSafeError("outside-workspace", "file path escapes store root");
  }
  let parentGuard: SyncParentGuard;
  if (params.privateMode) {
    rejectPrivateDirectoryPreservation(params.dirMode);
    parentGuard = ensureStoreDirectorySync({
      rootDir: params.rootDir,
      targetDir: path.dirname(filePath),
      mode: params.dirMode,
      messagePrefix: "private store",
    });
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new FsSafeError("not-file", `private store target must be a regular file: ${filePath}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  } else {
    parentGuard = ensureParentSync({
      rootDir: params.rootDir,
      filePath,
      mode: params.dirMode,
    });
  }
  const tempPath = path.join(
    parentGuard.dir,
    `.fs-safe-${process.pid}-${randomUUID()}.tmp`,
  );
  const io = AtomicIo.sync(fs);
  const owner = new AtomicTempOwner(tempPath, io);
  let originalFailure: AtomicTempFailure | undefined;
  try {
    getFsSafeTestHooks()?.beforeFileStoreSyncPrivateWrite?.(filePath);
    assertSyncStoreDirectoryReceipt(parentGuard);
    owner.start();
    io.fchmodSync = (descriptor, mode) => {
      try {
        fs.fchmodSync(descriptor, mode);
      } catch {
        // Best-effort on platforms that do not enforce POSIX modes.
      }
    };
    const temp = runSync(writeTempFile(io, {
      tempPath, content: params.content, mode: params.mode, sync: false,
      onIdentity: owner.onIdentity,
    }));
    owner.adopt(temp);
    // Preserve the store's strict fsync errors; the generic temp helper tolerates EPERM.
    const flush = params.durable && temp.identity.dev === parentGuard.exactStat.dev ? darwinFlush() : undefined;
    if (flush) flush.sync(temp.file.fd, false);
    else if (params.durable) fs.fsyncSync(temp.file.fd);
    verifyStoreFile(temp.file.fd, owner.identity, tempPath);
    assertSyncStoreDirectoryReceipt(parentGuard);
    if (params.allowDrvfsRenameRecovery === true) runSync(owner.prepareRecovery(params.content, parentGuard.dir));
    fs.renameSync(tempPath, filePath);
    owner.markRenamed();
    assertSyncStoreDirectoryReceipt(parentGuard);
    try {
      try {
        verifyStoreFile(temp.file.fd, owner.identity, filePath);
      } catch (error) {
        if (!owner.canRecoverHiddenRename || !hasErrorCode(error, "ENOENT")) throw error;
        runSync(owner.assertPublished(filePath));
      }
    } catch (error) {
      if (error instanceof FsSafeError) {
        throw error;
      }
      throw new FsSafeError("path-mismatch", "store target changed after write", errorCauseOptions(error));
    }
    assertSyncStoreDirectoryReceipt(parentGuard);
    if (params.durable) {
      syncDirectoryDescriptorSync(createDirectoryReceiptFromIdentity(
        parentGuard.dir,
        parentGuard.realPath,
        parentGuard.exactStat,
      ), { label: "store parent" }, fd => {
        if (!flush) fs.fsyncSync(fd);
        else if (!flush.sync(fd, true)) flush.sync(temp.file.fd, true);
      });
    }
    assertSyncStoreDirectoryReceipt(parentGuard);
    return filePath;
  } catch (error) {
    originalFailure = { error };
    throw error;
  } finally {
    runSync(owner.finish({ originalFailure, throwOnCleanupError: false }));
  }
}
