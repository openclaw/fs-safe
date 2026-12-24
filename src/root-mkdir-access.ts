import { randomUUID } from "node:crypto";
import path from "node:path";
import { createDirectoryWithReceipt } from "./create.js";
import { ownFileDescriptorSync } from "./create-owned-file.js";
import { createNearestExistingDirectoryGuard, inspectDirectoryIdentitySync } from "./directory-guard.js";
import { FsSafeError } from "./errors.js";
import type { ExactFileIdentity } from "./exact-identity.js";
import { captureNativeFdClose } from "./native-binding.js";
import { getNativeBinding } from "./native.js";
import { hasNodeErrorCode } from "./path.js";
import { snapshotPinnedMutationPolicy } from "./pinned-mutation-admission.js";
import { validatePinnedRelativePath } from "./pinned-operation.js";
import { assertRootIdentityCurrentSync, resolvePathInRoot, type RootContext } from "./root-context.js";
import { throwFsSafeReadError } from "./root-errors.js";
import { openRootFileSync } from "./root-file.js";
import type { Root } from "./root-impl.js";
import { movePathNative } from "./root-move-noreplace.js";
import type { RootMkdirOptions } from "./root-options.js";
import { resolveRootPathSync } from "./root-path.js";
import { removePathInRootNative } from "./root-remove-native.js";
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
  return { ...ownFileDescriptorSync(opened.fd, opened.close), identity: opened.exactIdentity };
}

function assertRoute(root: RootContext, pathname: string, identity: ExactFileIdentity): void {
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

export function getNfsMountIdentity(fd: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  const binding = getNativeBinding("nfsMountIdentity");
  if (!binding) throw new FsSafeError("helper-unavailable", "NFS mount identification requires a supported native helper");
  return preserveAccess(() => binding.nfsMountIdentity!(fd)) ?? undefined;
}

export async function mkdirWithAccessFrom(
  root: RootContext,
  operations: Pick<Root, "mkdir">,
  relativePath: string,
  options: RootMkdirOptions & { accessFrom: NonNullable<RootMkdirOptions["accessFrom"]> },
  allowRoot = false,
): Promise<void> {
  const accessFrom = options.accessFrom;
  const sourceRelative = accessFrom?.path;
  if (typeof sourceRelative !== "string" || accessFrom.exclusiveAccess !== true) {
    throw new TypeError("accessFrom requires a relative path and caller-held exclusiveAccess");
  }
  if (options.private) throw new TypeError("accessFrom cannot be combined with private creation");
  if (accessFrom.ownership !== undefined && accessFrom.ownership !== "exact" && accessFrom.ownership !== "caller-observed") {
    throw new TypeError("accessFrom ownership must be exact or caller-observed");
  }
  const observed = accessFrom.ownership === "caller-observed";
  const nfs = accessFrom.nfs;
  const mountId = nfs?.mountId;
  const posixAclMode = nfs?.posixAclMode === true;
  if (nfs !== undefined && (observed || nfs.authoritativeAccess !== true || nfs.ownerOnlyCreation !== true || typeof mountId !== "string" || !mountId)) {
    throw new TypeError("accessFrom NFS requires exact ownership, a mount ID, authoritativeAccess, and ownerOnlyCreation");
  }
  validatePinnedRelativePath(relativePath);
  validatePinnedRelativePath(sourceRelative);
  const binding = getNativeBinding("directoryAccessEquals", "copyDirectoryAccess", "openBeneath", "renameNoReplace", "rootRemovalStat", "rootRemovalUnlink");
  if (!binding || (observed && typeof binding.preserveObservedDirectoryAccess !== "function") ||
    (mountId !== undefined && (typeof binding.preserveNfsDirectoryAccess !== "function" || typeof binding.nfsMountIdentity !== "function")) ||
    (process.platform === "win32" && (typeof binding.openDirectoryAccessStage !== "function" ||
      typeof binding.settleDirectoryAccessStage !== "function" || typeof binding.closeOwnedFd !== "function"))) {
    throw new FsSafeError("helper-unavailable", "directory access preservation requires a supported native helper");
  }
  const accessEquals = (sourceFd: number, targetFd: number) => mountId !== undefined
    ? binding.preserveNfsDirectoryAccess!(sourceFd, targetFd, mountId, true, posixAclMode)
    : observed ? binding.preserveObservedDirectoryAccess!(sourceFd, targetFd, true)
      : binding.directoryAccessEquals!(sourceFd, targetFd);
  const policy = snapshotPinnedMutationPolicy(options.denyMutations, options.mutationSymlinks);
  const sourcePath = (await resolvePathInRoot(root, sourceRelative, { rejectSymlinks: true, resolveCanonical: true })).resolved;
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
    if (observed) options.assertBeforeMutation?.();
    assertSource();
    assertRoute(root, targetPath, held.identity);
    if (!preserveAccess(() => accessEquals(source.fd, held.fd))) {
      throw new FsSafeError("permission-unverified", "existing directory access differs from source");
    }
    assertSource();
    assertRoute(root, targetPath, held.identity);
    return true;
  };
  if (checkExisting()) return;
  const parentPath = path.dirname(targetPath);
  const assertMount = (fd: number) => {
    if (mountId !== undefined && preserveAccess(() => binding.nfsMountIdentity!(fd)) !== mountId) {
      throw new FsSafeError("permission-unverified", "NFS destination mount identity differs from source");
    }
  };
  if (mountId !== undefined) {
    preserveAccess(() => accessEquals(source.fd, source.fd));
    const ancestor = await createNearestExistingDirectoryGuard(root.rootReal, parentPath, { bigint: true });
    using existing = openDirectory(root, ancestor.dir);
    assertRoute(root, ancestor.dir, ancestor.stat);
    assertMount(existing.fd);
  }
  if (parentPath !== root.rootReal) await operations.mkdir(`./${path.relative(root.rootReal, parentPath)}`, mutation);
  const parentIdentity = inspectDirectoryIdentitySync(parentPath);
  const stagePath = mountId === undefined ? path.join(parentPath, `.fs-safe-directory-${randomUUID()}`) : targetPath;
  await resolveGuardedWritePathInRoot(root, {
    ...mutation, relativePath: `./${path.relative(root.rootReal, stagePath)}`, protectDeniedAncestors: true,
  });
  const assertCleanupParent = () => {
    options.assertBeforeMutation?.();
    assertRoute(root, parentPath, parentIdentity);
    if (mountId !== undefined) {
      using parent = openDirectory(root, parentPath);
      assertMount(parent.fd);
    }
  };
  const assertParent = () => {
    assertCleanupParent();
    assertSource();
  };
  let stage: Awaited<ReturnType<typeof createDirectoryWithReceipt>>;
  try {
    stage = await createDirectoryWithReceipt(stagePath, {
      ...(process.platform === "win32" ? { private: true } : { mode: 0o700 }),
      assertBeforeMutation: assertParent,
    }, { expectedParentIdentity: parentIdentity });
  } catch (error) {
    if (mountId !== undefined && (hasNodeErrorCode(error, "already-exists") || hasNodeErrorCode(error, "EEXIST")) && checkExisting()) return;
    throw error;
  }
  let failure: { error: unknown } | undefined;
  let preparedFd: number | undefined;
  let retainedStage: ReturnType<typeof ownFileDescriptorSync> | undefined;
  using retainedOwner = { [Symbol.dispose]() { retainedStage?.close(); } };
  const assertCleanupStage = () => {
    assertCleanupParent();
    assertRoute(root, stagePath, stage.stat);
  };
  const assertStage = () => {
    assertParent();
    assertRoute(root, stagePath, stage.stat);
    if (preparedFd !== undefined) {
      if (!preserveAccess(() => accessEquals(source.fd, preparedFd!))) {
        throw new FsSafeError("permission-unverified", "source directory access changed before publication");
      }
    }
  };
  try {
    using held = openDirectory(root, stagePath);
    inspectDirectoryIdentitySync(stagePath, stage.stat);
    if (held.identity.dev !== stage.stat.dev || held.identity.ino !== stage.stat.ino) {
      throw new FsSafeError("path-mismatch", "created directory changed before access preservation");
    }
    assertStage();
    if (process.platform === "win32") {
      const close = captureNativeFdClose(binding);
      using parent = openDirectory(root, parentPath);
      inspectDirectoryIdentitySync(parentPath, parentIdentity);
      retainedStage = ownFileDescriptorSync(preserveAccess(() => binding.openDirectoryAccessStage!(held.fd, parent.fd, path.basename(stagePath))), close);
    }
    preserveAccess(() => mountId !== undefined
      ? binding.preserveNfsDirectoryAccess!(source.fd, held.fd, mountId, false, posixAclMode)
      : observed ? binding.preserveObservedDirectoryAccess!(source.fd, held.fd, false)
        : binding.copyDirectoryAccess!(source.fd, retainedStage?.fd ?? held.fd));
    preparedFd = held.fd;
    assertStage();
    if (mountId !== undefined) {
      if (!checkExisting()) throw new FsSafeError("path-mismatch", "created NFS directory disappeared");
      return;
    }
    let published = false;
    try {
      await movePathNative(root, {
        ...mutation, requireNative: true, assertBeforeMutation: assertStage,
      }, {
        sourcePath: stagePath, sourceParentPath: parentPath,
        targetPath, targetParentPath: parentPath, expectedSourceIdentity: stage.stat,
        retainedDirectoryAccessStage: retainedStage?.fd,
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
  try {
    if (retainedStage) {
      try {
        inspectDirectoryIdentitySync(stagePath, stage.stat);
        assertCleanupStage();
        using parent = openDirectory(root, parentPath);
        inspectDirectoryIdentitySync(parentPath, parentIdentity);
        preserveAccess(() => binding.settleDirectoryAccessStage!(retainedStage!.fd, parent.fd, path.basename(stagePath)));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    } else {
      await removePathInRootNative(root, stagePath, {
        ...mutation, recursive: false, force: true, assertBeforeMutation: assertCleanupStage,
      });
    }
  } catch (cleanup) {
    throw new FsSafeError("helper-failed", "directory access staging cleanup failed", {
      cause: failure === undefined ? cleanup : new AggregateError([failure.error, cleanup]),
      details: { path: targetPath, stageDirectory: stagePath, cleanup: "preserved" },
    });
  }
  if (failure !== undefined) throw failure.error;
}
