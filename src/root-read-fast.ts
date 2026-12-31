import fsSync, { type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeMaxBytes } from "./byte-budget.js";
import { assertNoUnsafeDeviceReadPath } from "./device-path.js";
import { FsSafeError } from "./errors.js";
import { exactFileIdentity, numberStats } from "./exact-identity.js";
import { recordFileOpenFailure } from "./opened-file-failure.js";
import { hasNodeErrorCode, isNotFoundPathError, isSymlinkOpenError } from "./path.js";
import { readOpenedFileSafely, type ReadResult } from "./read-opened-file.js";
import { resolveReadOpenFlags } from "./read-open-flags.js";
import { realpathNative } from "./realpath.js";
import { assertRootIdentityCurrent, assertValidRootRelativePath, type RootContext } from "./root-context.js";
import {
  errorCauseOptions,
  fileNotFoundError,
  hardlinkedPathNotAllowedError,
  pathTraversalPermissionError,
} from "./root-errors.js";
import { rootHandleContext } from "./root-handle-context.js";
import type { Root } from "./root-impl.js";
import { readDefaults, type RootReadFastOptions } from "./root-options.js";
import { inspectFileIdentity } from "./strict-file-identity.js";
import { getFsSafeTestHooks } from "./test-hooks.js";

const FAST_READ_FLAGS = resolveReadOpenFlags() | (fsSync.constants.O_NOCTTY ?? 0);

function pathMismatchError(): FsSafeError {
  return new FsSafeError("path-mismatch", "opened file is not at the requested root path");
}

function sameIdentity(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function canReadFileInRootFast(relativePath: string): boolean {
  return process.platform !== "win32" &&
    relativePath.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..") &&
    relativePath !== "~" &&
    !relativePath.startsWith("~/");
}

async function descriptorPathMatches(handle: FileHandle, identity: BigIntStats, filePath: string): Promise<boolean> {
  if (process.platform === "linux" || process.platform === "android") {
    const linked = await fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
    if (linked !== undefined) return linked === filePath;
  }
  const real = await realpathNative(filePath).catch(() => undefined);
  if (real !== filePath) return false;
  const current = await fs.stat(filePath, { bigint: true }).catch(() => undefined);
  return current !== undefined && sameIdentity(current, identity);
}

function admissionError(error: unknown, filePath: string): unknown {
  if (isNotFoundPathError(error)) return fileNotFoundError(error instanceof Error ? error : undefined);
  if (isSymlinkOpenError(error)) return new FsSafeError("symlink", "symlink open blocked", { cause: error });
  if (hasNodeErrorCode(error, "ENAMETOOLONG")) {
    return new FsSafeError("invalid-path", "relative path is too long", errorCauseOptions(error));
  }
  return pathTraversalPermissionError(error, filePath) ?? error;
}

export async function readRootFileFast(
  root: Pick<Root, "defaults" | "read">,
  relativePath: string,
  options: RootReadFastOptions = {},
): Promise<ReadResult> {
  let context: RootContext;
  try {
    context = rootHandleContext(root);
  } catch {
    throw new FsSafeError("invalid-path", "readRootFileFast requires a Root created by fs-safe");
  }
  const maxBytes = normalizeMaxBytes(options.maxBytes, { defaultValue: readDefaults(root.defaults).maxBytes });
  if (!canReadFileInRootFast(relativePath)) {
    return await root.read(relativePath, { maxBytes, symlinks: "reject", hardlinks: "reject" });
  }
  return await readFileInRootFast(context, relativePath, maxBytes);
}

async function readFileInRootFast(
  root: RootContext,
  relativePath: string,
  maxBytes: number | undefined,
): Promise<ReadResult> {
  assertValidRootRelativePath(relativePath);
  const filePath = path.join(root.rootReal, relativePath);
  assertNoUnsafeDeviceReadPath(filePath);
  await assertRootIdentityCurrent(root);
  const parent = path.dirname(filePath);
  if (parent !== root.rootReal) {
    const realParent = await realpathNative(parent).catch((error: unknown) => {
      throw admissionError(error, filePath);
    });
    if (realParent !== parent) throw pathMismatchError();
  }
  const hooks = getFsSafeTestHooks();
  let listed: BigIntStats;
  let handle: FileHandle;
  try {
    listed = await fs.lstat(filePath, { bigint: true });
    if (listed.isSymbolicLink()) throw new FsSafeError("symlink", "symlink not allowed");
    if (!listed.isFile()) throw new FsSafeError("not-file", "not a file");
    if (hooks?.beforeOpen) await hooks.beforeOpen(filePath, FAST_READ_FLAGS);
    handle = await fs.open(filePath, FAST_READ_FLAGS).catch((error: unknown) =>
      recordFileOpenFailure(error, filePath));
  } catch (error) {
    throw admissionError(error, filePath);
  }
  try {
    if (hooks?.afterOpen) await hooks.afterOpen(filePath, handle);
    const identity: BigIntStats = await inspectFileIdentity(() => handle.stat({ bigint: true }));
    if (!sameIdentity(identity, listed) || !(await descriptorPathMatches(handle, identity, filePath))) {
      throw pathMismatchError();
    }
    if (!identity.isFile()) throw new FsSafeError("not-file", "not a file");
    const current = await fs.lstat(filePath, { bigint: true }).catch(() => undefined);
    if (!current || !sameIdentity(current, identity)) {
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
        realPath: filePath,
        stat: numberStats(identity),
        exactIdentity: exactFileIdentity(identity),
      },
      maxBytes,
    });
  } finally {
    await handle.close().catch(() => {});
  }
}
