import fsSync, { type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import path from "node:path";
import { FsSafeError } from "./errors.js";
import { exactFileIdentity, numberStats } from "./exact-identity.js";
import { recordFileOpenFailure } from "./opened-file-failure.js";
import { resolveOpenedFileRealPathForFd } from "./opened-realpath.js";
import { isNotFoundPathError, isSymlinkOpenError } from "./path.js";
import { readOpenedFileSafely, type ReadResult } from "./read-opened-file.js";
import { resolveReadOpenFlags } from "./read-open-flags.js";
import { realpathNative } from "./realpath.js";
import { assertRootIdentityCurrent, assertValidRootRelativePath, type RootContext } from "./root-context.js";
import { fileNotFoundError, hardlinkedPathNotAllowedError } from "./root-errors.js";
import { inspectFileIdentity } from "./strict-file-identity.js";
import { getFsSafeTestHooks } from "./test-hooks.js";

const FAST_READ_FLAGS = resolveReadOpenFlags() | (fsSync.constants.O_NOCTTY ?? 0);

function pathMismatchError(): FsSafeError {
  return new FsSafeError("path-mismatch", "opened file is not at the requested root path");
}

export function canReadFileInRootFast(relativePath: string): boolean {
  return process.platform !== "win32" &&
    relativePath.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..") &&
    relativePath !== "~" &&
    !relativePath.startsWith("~/");
}

export async function readFileInRootFast(
  root: RootContext,
  params: { relativePath: string; maxBytes?: number },
): Promise<ReadResult> {
  assertValidRootRelativePath(params.relativePath);
  const filePath = path.join(root.rootReal, params.relativePath);
  const parent = path.dirname(filePath);
  const rejectInsideRoot = async (error: unknown): Promise<never> => {
    if (parent !== root.rootReal && await realpathNative(parent).catch(() => undefined) !== parent) {
      throw pathMismatchError();
    }
    await assertRootIdentityCurrent(root);
    throw error;
  };
  const hooks = getFsSafeTestHooks();
  let handle: FileHandle;
  try {
    const listed = await fs.lstat(filePath, { bigint: true });
    if (listed.isSymbolicLink()) throw new FsSafeError("symlink", "symlink not allowed");
    if (!listed.isFile()) throw new FsSafeError("not-file", "not a file");
    if (hooks?.beforeOpen) await hooks.beforeOpen(filePath, FAST_READ_FLAGS);
    handle = await fs.open(filePath, FAST_READ_FLAGS).catch((error: unknown) =>
      recordFileOpenFailure(error, filePath));
  } catch (error) {
    if (isNotFoundPathError(error)) {
      return await rejectInsideRoot(fileNotFoundError(error instanceof Error ? error : undefined));
    }
    if (isSymlinkOpenError(error)) {
      return await rejectInsideRoot(new FsSafeError("symlink", "symlink open blocked", { cause: error }));
    }
    return await rejectInsideRoot(error);
  }
  try {
    if (hooks?.afterOpen) await hooks.afterOpen(filePath, handle);
    const identity: BigIntStats = await inspectFileIdentity(() => handle.stat({ bigint: true }));
    const { realPath } = await resolveOpenedFileRealPathForFd(handle.fd, identity, filePath)
      .catch(() => ({ realPath: undefined }));
    if (realPath !== filePath) {
      throw pathMismatchError();
    }
    if (!identity.isFile()) throw new FsSafeError("not-file", "not a file");
    const current = await fs.lstat(filePath, { bigint: true }).catch(() => undefined);
    if (!current || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw pathMismatchError();
    }
    if (identity.nlink > 1n || current.nlink > 1n) {
      throw hardlinkedPathNotAllowedError();
    }
    await assertRootIdentityCurrent(root);
    return await readOpenedFileSafely({
      opened: {
        handle,
        containment: "best-effort",
        realPath,
        stat: numberStats(identity),
        exactIdentity: exactFileIdentity(identity),
      },
      maxBytes: params.maxBytes,
    });
  } finally {
    await handle.close().catch(() => {});
  }
}
