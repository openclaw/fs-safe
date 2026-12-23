import { randomUUID } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { createDirectoryWithReceipt } from "./create.js";
import { removeCreationDirectoryAsync } from "./creation-boundary.js";
import { inspectDirectoryIdentitySync } from "./directory-guard.js";
import { FsSafeError } from "./errors.js";
import { getNativeBinding } from "./native.js";
import { hasNodeErrorCode } from "./path.js";
import { snapshotPinnedMutationPolicy } from "./pinned-mutation-admission.js";
import { assertRootIdentityCurrentSync, resolvePathInRoot, type RootContext } from "./root-context.js";
import { throwFsSafeReadError } from "./root-errors.js";
import { openRootFileSync } from "./root-file.js";
import type { Root } from "./root-impl.js";
import type { RootMkdirOptions } from "./root-options.js";
import { resolveRootPathSync } from "./root-path.js";
import { resolveGuardedWritePathInRoot } from "./root-write-admission.js";

function openDirectory(root: RootContext, pathname: string) {
  const opened = openRootFileSync({
    absolutePath: pathname, rootPath: root.rootReal, rootRealPath: root.rootReal,
    boundaryLabel: "root", rejectSymlinks: true, rejectHardlinks: false, allowedType: "directory",
  });
  if (!opened.ok) {
    if (isMissing(opened.error)) throw new FsSafeError("not-found", "directory not found", { cause: opened.error });
    if (opened.error === undefined) throw new FsSafeError("not-file", "access source must be a directory");
    throwFsSafeReadError(opened.error, "directory access");
  }
  const identity = fs.fstatSync(opened.fd, { bigint: true });
  let live = true;
  const close = () => {
    if (!live) return;
    live = false;
    if (opened.close) opened.close();
    else fs.closeSync(opened.fd);
  };
  return { fd: opened.fd, identity, close, [Symbol.dispose]: close };
}

function assertRoute(root: RootContext, pathname: string, identity: BigIntStats): void {
  assertRootIdentityCurrentSync(root);
  const resolved = resolveRootPathSync({
    absolutePath: pathname, rootPath: root.rootReal, rootCanonicalPath: root.rootReal,
    rootIdentity: root.rootIdentity, boundaryLabel: "root", rejectSymlinks: true,
    rejectFinalSymlink: true,
  });
  if (resolved.canonicalPath !== pathname) throw new FsSafeError("path-mismatch", "directory access route changed");
  inspectDirectoryIdentitySync(pathname, identity);
}

function isMissing(error: unknown): boolean {
  return hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "not-found");
}

function preserveAccess<T>(operation: () => T): T {
  try { return operation(); }
  catch (cause) {
    if (["ENOTSUP", "EOPNOTSUPP", "ENOSYS"].some(code => hasNodeErrorCode(cause, code))) {
      throw new FsSafeError("helper-unavailable", "directory access policy cannot be preserved on this filesystem", { cause });
    }
    if (["EACCES", "EPERM"].some(code => hasNodeErrorCode(cause, code))) {
      throw new FsSafeError("permission-denied", "directory access policy could not be preserved", { cause });
    }
    throw cause;
  }
}

export async function mkdirWithAccessFrom(
  root: RootContext,
  operations: Pick<Root, "mkdir" | "move">,
  relativePath: string,
  options: RootMkdirOptions & { accessFrom: string },
  allowRoot = false,
): Promise<void> {
  if (typeof options.accessFrom !== "string") throw new TypeError("accessFrom must be a relative directory path");
  if (options.private) throw new TypeError("accessFrom cannot be combined with private creation");
  const binding = getNativeBinding("directoryAccessEquals", "copyDirectoryAccess");
  if (!binding?.directoryAccessEquals || !binding.copyDirectoryAccess) {
    throw new FsSafeError("helper-unavailable", "directory access preservation requires a supported native helper");
  }
  const policy = snapshotPinnedMutationPolicy(options.denyMutations, options.mutationSymlinks);
  const sourcePath = (await resolvePathInRoot(root, options.accessFrom, { rejectSymlinks: true, resolveCanonical: true })).resolved;
  using source = openDirectory(root, sourcePath);
  const mutation = { ...policy, mutationSymlinks: "reject" as const, assertBeforeMutation: options.assertBeforeMutation };
  const targetPath = (await resolveGuardedWritePathInRoot(root, {
    ...mutation, relativePath, protectDeniedAncestors: true,
  })).resolved;
  if (!allowRoot && targetPath === root.rootReal) throw new FsSafeError("outside-workspace", "creation requires a child directory");
  const assertSource = () => assertRoute(root, sourcePath, source.identity);
  const checkExisting = () => {
    let target: ReturnType<typeof openDirectory>;
    try { target = openDirectory(root, targetPath); }
    catch (error) { if (isMissing(error)) return false; throw error; }
    using held = target;
    assertSource();
    assertRoute(root, targetPath, held.identity);
    if (!preserveAccess(() => binding.directoryAccessEquals!(source.fd, held.fd))) {
      throw new FsSafeError("permission-unverified", "existing directory access differs from source");
    }
    assertSource();
    assertRoute(root, targetPath, held.identity);
    return true;
  };
  if (checkExisting()) return;
  const parentPath = path.dirname(targetPath);
  if (parentPath !== root.rootReal) await operations.mkdir(path.relative(root.rootReal, parentPath), mutation);
  const parentIdentity = inspectDirectoryIdentitySync(parentPath);
  const stagePath = path.join(parentPath, `.fs-safe-directory-${randomUUID()}`);
  await resolveGuardedWritePathInRoot(root, {
    ...mutation, relativePath: path.relative(root.rootReal, stagePath), protectDeniedAncestors: true,
  });
  const assertCleanupParent = () => {
    options.assertBeforeMutation?.();
    assertRoute(root, parentPath, parentIdentity);
  };
  const assertParent = () => {
    assertCleanupParent();
    assertSource();
  };
  const stage = await createDirectoryWithReceipt(stagePath, { private: true, assertBeforeMutation: assertParent }, {
    expectedParentIdentity: parentIdentity,
  });
  const payloadPath = path.join(stagePath, "directory");
  let payload: BigIntStats | undefined;
  let failure: { error: unknown } | undefined;
  let preparedFd: number | undefined;
  const assertCleanupStage = () => {
    assertCleanupParent();
    assertRoute(root, stagePath, stage.stat);
  };
  const assertStage = () => {
    assertParent();
    assertRoute(root, stagePath, stage.stat);
    if (preparedFd !== undefined) {
      assertRoute(root, payloadPath, payload!);
      if (!preserveAccess(() => binding.directoryAccessEquals!(source.fd, preparedFd!))) {
        throw new FsSafeError("permission-unverified", "source directory access changed before publication");
      }
    }
  };
  try {
    await resolveGuardedWritePathInRoot(root, {
      ...mutation, relativePath: path.relative(root.rootReal, payloadPath), protectDeniedAncestors: true,
    });
    const created = await createDirectoryWithReceipt(payloadPath, { private: true, assertBeforeMutation: assertStage }, {
      expectedParentIdentity: stage.stat,
    });
    payload = created.stat;
    using held = openDirectory(root, payloadPath);
    inspectDirectoryIdentitySync(payloadPath, created.stat);
    if (held.identity.dev !== created.stat.dev || held.identity.ino !== created.stat.ino) {
      throw new FsSafeError("path-mismatch", "created directory changed before access preservation");
    }
    assertStage();
    inspectDirectoryIdentitySync(payloadPath, held.identity);
    preserveAccess(() => binding.copyDirectoryAccess!(source.fd, held.fd));
    preparedFd = held.fd;
    assertStage();
    inspectDirectoryIdentitySync(payloadPath, held.identity);
    let published = false;
    try {
      await operations.move(path.relative(root.rootReal, payloadPath), path.relative(root.rootReal, targetPath), {
        ...mutation, overwrite: false, assertBeforeMutation: assertStage,
      });
      published = true;
    } catch (error) {
      if ((!hasNodeErrorCode(error, "already-exists") && !hasNodeErrorCode(error, "EEXIST")) || !checkExisting()) throw error;
    }
    preparedFd = undefined;
    if (published) assertRoute(root, targetPath, held.identity);
    if (!checkExisting()) throw new FsSafeError("path-mismatch", "published directory disappeared");
  } catch (error) {
    failure = { error };
  }
  preparedFd = undefined;
  const cleanup: unknown[] = [];
  if (payload) {
    try { await removeCreationDirectoryAsync(payloadPath, payload, assertCleanupStage); }
    catch (error) { cleanup.push(error); }
  }
  try { await removeCreationDirectoryAsync(stagePath, stage.stat, assertCleanupParent); }
  catch (error) { cleanup.push(error); }
  if (cleanup.length) {
    throw new FsSafeError("helper-failed", "directory access staging cleanup failed", {
      cause: new AggregateError(failure === undefined ? cleanup : [failure.error, ...cleanup]),
      details: { path: targetPath, stageDirectory: stagePath, cleanup: "preserved" },
    });
  }
  if (failure !== undefined) throw failure.error;
}
