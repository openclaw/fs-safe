import fsSync, { type BigIntStats, type Dir } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { runAsync, runSync, wait, type Procedure } from "./atomic-io.js";
import { assertDirectoryGuard, captureDirectoryGuard, type AnyAsyncDirectoryGuard } from "./directory-guard.js";
import { directoryEntryPath } from "./directory-entry-path.js";
import { FsSafeError } from "./errors.js";
import { inspectFileIdentitySync } from "./strict-file-identity.js";
import { assertNoWindowsPathAlias } from "./windows-path-alias.js";
import { createSuppressedError } from "./suppressed-error.js";

type RemoveOptions = { recursive?: boolean; force?: boolean; assertBeforeMutation?: () => void };
function rmOptions(options: RemoveOptions): { recursive?: boolean; force?: boolean } {
  return {
    ...(options.recursive !== undefined ? { recursive: options.recursive } : {}),
    ...(options.force !== undefined ? { force: options.force } : {}),
  };
}
type RemovalIo = {
  open(target: string): Dir | Promise<Dir>;
  read(directory: Dir): fsSync.Dirent | null | Promise<fsSync.Dirent | null>;
  close(directory: Dir): void | Promise<void>;
  unlink(target: string): void | Promise<void>;
  rmdir(target: string): void | Promise<void>;
};
const asyncIo: RemovalIo = {
  open: target => fs.opendir(target, { bufferSize: 1 }), read: dir => dir.read(),
  close: dir => dir.close(), unlink: target => fs.unlink(target), rmdir: target => fs.rmdir(target),
};
const syncIo: RemovalIo = {
  open: target => fsSync.opendirSync(target, { bufferSize: 1 }), read: dir => dir.readSync(),
  close: dir => dir.closeSync(), unlink: target => fsSync.unlinkSync(target), rmdir: target => fsSync.rmdirSync(target),
};

// Do not delegate Windows recursion to a runtime's rm implementation: some
// Electron builds follow junctions. Both drivers use this same no-follow walk.
function* removeWindowsTree(io: RemovalIo, target: string, options: RemoveOptions): Procedure<void> {
  target = directoryEntryPath(target);
  assertNoWindowsPathAlias(target, "filesystem");
  const guards: AnyAsyncDirectoryGuard[] = [captureDirectoryGuard(path.dirname(target), "native", { bigint: true })];
  function assertCurrent(): void {
    for (const guard of guards) {
      try { assertDirectoryGuard(guard, "native"); }
      catch (cause) { throw new FsSafeError("path-mismatch", "cleanup ancestor changed", { cause }); }
    }
  }
  function inspect(target: string, expected?: BigIntStats): BigIntStats {
    assertCurrent();
    return inspectFileIdentitySync(() => fsSync.lstatSync(target, { bigint: true }), expected);
  }
  function* visit(target: string): Procedure<void> {
    assertNoWindowsPathAlias(target, "filesystem");
    let initial: BigIntStats;
    try { initial = inspect(target); }
    catch (error) {
      if (options.force && (error as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
      throw error;
    }
    // lstat classifies junctions and directory symlinks as leaves, including
    // dangling links. Never enumerate their targets or rely on Dirent hints.
    if (initial.isDirectory() && !initial.isSymbolicLink()) {
      const guard = captureDirectoryGuard(target, "native", { bigint: true, initial });
      if (guard.realPath !== path.join(guards[guards.length - 1]!.realPath, path.basename(target))) {
        throw new FsSafeError("path-mismatch", "cleanup directory resolves through a reparse point");
      }
      guards.push(guard);
      try {
        assertCurrent();
        const directory = yield* wait(io.open(target));
        let failure: { error: unknown } | undefined;
        try {
          while (true) {
            assertCurrent();
            const entry = yield* wait(io.read(directory));
            assertCurrent();
            if (!entry) break;
            yield* visit(path.join(target, entry.name));
          }
        } catch (error) { failure = { error }; throw error; }
        finally {
          try { yield* wait(io.close(directory)); }
          catch (error) {
            if (failure) throw createSuppressedError(error, failure.error, "cleanup and directory close both failed");
            throw error;
          }
        }
      } finally { guards.pop(); }
    }
    options.assertBeforeMutation?.();
    try {
      inspect(target, initial);
      yield* wait(initial.isDirectory() && !initial.isSymbolicLink() ? io.rmdir(target) : io.unlink(target));
    } catch (error) {
      if (!options.force || (error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
    }
    assertCurrent();
  }
  yield* visit(target);
}

export async function removePath(target: string, options: RemoveOptions = {}): Promise<void> {
  if (process.platform === "win32" && options.recursive) return runAsync(removeWindowsTree(asyncIo, target, options));
  options.assertBeforeMutation?.();
  await fs.rm(target, rmOptions(options));
}

export function removePathSync(target: string, options: RemoveOptions = {}): void {
  if (process.platform === "win32" && options.recursive) return runSync(removeWindowsTree(syncIo, target, options));
  options.assertBeforeMutation?.();
  fsSync.rmSync(target, rmOptions(options));
}
