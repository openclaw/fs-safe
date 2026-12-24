import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { sidecarStagingPath, cleanupSidecarStages } from "./sidecar-lock-staging.js";
import { createSuppressedError } from "./suppressed-error.js";
import { syncFile } from "./file-sync.js";
import { sidecarPublicationAdmission } from "./sidecar-lock-publication-context.js";
import { FsSafeError } from "./errors.js";
import { sameFileIdentity, sameFileIdentityForCleanup } from "./file-identity.js";
import { readSidecarLockRawSnapshotSync } from "./sidecar-lock-reclaim.js";
import { isHardlinkFallbackError } from "./hardlink-fallback.js";
import { getNativeBinding } from "./native.js";
import { noReplaceUnavailable } from "./native-noreplace.js";
import type { NativeWriteParent } from "./pinned-write-types.js";
import { getFsSafeTestHooks } from "./test-hooks.js";
import { sidecarParentDefersUnlink } from "./sidecar-lock-filesystem.js";

function optionalDirectoryPersistence(error: unknown): boolean {
  return ["EACCES", "EPERM", "EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException)?.code ?? "");
}

function openPublicationParent(target: string): number | undefined {
  try { return fs.openSync(path.dirname(target), fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)); }
  catch (error) { if (!optionalDirectoryPersistence(error)) throw error; }
}

export type SidecarPublicationOptions = {
  nativeParent?: NativeWriteParent;
  assertCurrent?: () => void;
  assertCleanupCandidate?: (candidate: string) => void;
  onConflict?: (error: unknown) => void;
  prepare?: (fd: number) => void;
  requireExactIdentity?: boolean;
};

// Final lock ownership never comes from staging cleanup or an observed PID.
class SidecarPublication {
  readonly temporaryPath: string;
  private identity?: BigIntStats;
  private temporaryIdentity?: BigIntStats;
  private publishedIdentity?: BigIntStats;
  private published = false;
  private ownedParent?: number;
  private parentIdentity: BigIntStats;
  close(): void {
    const fd = this.ownedParent;
    this.ownedParent = undefined;
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* Preserve the creation outcome. */ }
  }
  constructor(readonly targetPath: string, readonly raw: string, readonly options: SidecarPublicationOptions) {
    if (!options.nativeParent) {
      const binding = getNativeBinding();
      if (binding && (binding.renameNoReplace || binding.linkBeneath)) {
        this.ownedParent = openPublicationParent(targetPath);
        if (this.ownedParent !== undefined) options = { ...options, nativeParent: { fd: this.ownedParent, binding } };
      }
    }
    this.options = options;
    try {
      this.parentIdentity = options.nativeParent
        ? fs.fstatSync(options.nativeParent.fd, { bigint: true })
        : fs.statSync(path.dirname(targetPath), { bigint: true });
      this.temporaryPath = sidecarStagingPath(targetPath);
      cleanupSidecarStages(targetPath, candidate => {
        this.assertParent();
        if (candidate) options.assertCleanupCandidate?.(candidate);
      }, options.nativeParent);
    } catch (error) {
      this.close();
      throw error;
    }
  }
  get flush() {
    return process.platform === "darwin" ? this.options.nativeParent?.binding : undefined;
  }
  assertParent(): void {
    this.options.assertCurrent?.();
    const parent = fs.statSync(path.dirname(this.targetPath), { bigint: true });
    if (!parent.isDirectory() || !sameFileIdentityForCleanup(parent, this.parentIdentity)) {
      throw new FsSafeError("path-mismatch", "sidecar publication parent changed");
    }
  }
  remember(fd: number, exclusive = false): BigIntStats {
    this.published = exclusive;
    this.identity = fs.fstatSync(fd, { bigint: true });
    if (this.options.requireExactIdentity && (!this.identity.isFile() || this.identity.nlink !== 1n ||
      !sameFileIdentityForCleanup(this.identity, this.identity))) {
      throw new FsSafeError("path-mismatch", "sidecar stage has no exact creation identity");
    }
    return this.identity;
  }
  private assertNamed(name: string, fd: number, links: bigint): void {
    this.assertParent();
    const opened = fs.fstatSync(fd, { bigint: true });
    const named = fs.lstatSync(name, { bigint: true });
    const previous = name === this.temporaryPath ? this.temporaryIdentity : this.publishedIdentity;
    const pathStable = !previous || sameFileIdentityForCleanup(named, previous);
    const heldMatches = this.identity && (this.options.requireExactIdentity
      ? sameFileIdentityForCleanup(opened, this.identity) : sameFileIdentity(opened, this.identity));
    let namedMatches = this.identity && sameFileIdentityForCleanup(named, this.identity);
    if (!namedMatches && !this.options.requireExactIdentity && named.isFile() && !named.isSymbolicLink()) {
      // Raw lock ownership already tolerates descriptor/path identity drift:
      // verify the complete in-memory owner token through a stable pathname.
      const snapshot = readSidecarLockRawSnapshotSync(name, { allowDescriptorIdentityDrift: true });
      namedMatches = !!snapshot?.stat && snapshot.raw === this.raw && sameFileIdentityForCleanup(named, snapshot.stat);
    }
    if (!opened.isFile() || !named.isFile() || named.isSymbolicLink() || !heldMatches ||
      !namedMatches || !pathStable || opened.nlink !== links || named.nlink !== links) {
      throw new FsSafeError("path-mismatch", "sidecar publication identity changed");
    }
    if (name === this.temporaryPath) this.temporaryIdentity ??= named;
    else this.publishedIdentity ??= named;
  }

  publish(fd: number): boolean {
    this.assertNamed(this.temporaryPath, fd, 1n);
    getFsSafeTestHooks()?.beforeSidecarLockPublish?.(this.targetPath, this.temporaryPath);
    this.assertNamed(this.temporaryPath, fd, 1n);
    const native = this.options.nativeParent;
    const source = path.basename(this.temporaryPath), target = path.basename(this.targetPath);
    if (native?.binding.renameNoReplace) {
      try {
        native.binding.renameNoReplace(native.fd, source, native.fd, target);
        this.published = true;
      } catch (error) {
        if (!noReplaceUnavailable(error, "sidecar publication", true)) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") this.options.onConflict?.(error);
          throw error;
        }
      }
    }
    if (!this.published) {
      // NFS retains an open, unlinked stage as a second hidden `.nfs*` link.
      if (sidecarParentDefersUnlink(this.targetPath, this.parentIdentity.dev, native)) return false;
      try {
        if (native?.binding.linkBeneath) native.binding.linkBeneath(native.fd, source, native.fd, target);
        else fs.linkSync(this.temporaryPath, this.targetPath);
        this.published = true;
      } catch (error) {
        // These errors establish that linking cannot publish here. Permission
        // refusals still have to pass the final exclusive open; never mask it.
        if (isHardlinkFallbackError(error)) return false;
        if ((error as NodeJS.ErrnoException).code === "EEXIST") this.options.onConflict?.(error);
        throw error;
      }
      this.assertNamed(this.targetPath, fd, 2n);
      this.assertNamed(this.temporaryPath, fd, 2n);
      this.removeTemporary(fd);
    }
    this.finish(fd, true);
    return true;
  }
  finish(fd: number, staged = false): void {
    this.assertNamed(this.targetPath, fd, 1n);
    const native = this.options.nativeParent;
    const parent = native?.fd ?? (process.platform !== "win32" ? openPublicationParent(this.targetPath) : undefined);
    if (parent !== undefined) {
      try {
        this.assertParent();
        const barrier = this.flush?.flushDarwinSync;
        let persisted = false;
        try {
          if (barrier) persisted = barrier(parent, false);
          else fs.fsyncSync(parent);
        } catch (error) {
          if (!optionalDirectoryPersistence(error)) throw error;
        }
        if (staged && barrier && !persisted) barrier(fd, true);
      } finally { if (!native) fs.closeSync(parent); }
    }
    this.assertNamed(this.targetPath, fd, 1n);
  }
  cleanup(fd: number): void {
    if (this.published) this.removeName(this.targetPath, fd);
    this.removeTemporary(fd);
  }
  removeTemporary(fd: number): void {
    this.removeName(this.temporaryPath, fd);
  }
  private removeName(pathname: string, fd: number): void {
    if (!this.identity) return;
    this.assertParent();
    const current = fs.lstatSync(pathname, { bigint: true, throwIfNoEntry: false });
    if (!current) return;
    const expected = pathname === this.temporaryPath ? this.temporaryIdentity ?? this.identity
      : this.publishedIdentity ?? this.identity;
    if (!current.isFile() || current.isSymbolicLink() || !sameFileIdentityForCleanup(current, expected)) {
      return;
    }
    const native = this.options.nativeParent;
    if (native?.binding.removeStagedFile) {
      const removed = native.binding.removeStagedFile(native.fd, path.basename(pathname), fd);
      if (removed !== "removed" && removed !== "name-absent") {
        throw new FsSafeError("path-mismatch", "sidecar stage cleanup lost identity");
      }
    } else fs.unlinkSync(pathname);
  }
}

export function createSidecarFileSync(
  targetPath: string, raw: string,
  open: (pathname: string) => number,
  options: SidecarPublicationOptions = {},
): { fd: number; identity: BigIntStats } {
  const publication = new SidecarPublication(targetPath, raw, options);
  let fd: number | undefined;
  try {
    publication.assertParent();
    fd = open(publication.temporaryPath);
    let identity = publication.remember(fd);
    options.prepare?.(fd);
    fs.writeFileSync(fd, raw, "utf8");
    const barrier = publication.flush?.flushDarwinSync;
    if (barrier) barrier(fd, false);
    else fs.fsyncSync(fd);
    if (!publication.publish(fd)) {
      publication.removeTemporary(fd);
      const stagedFd = fd;
      fd = undefined;
      fs.closeSync(stagedFd);
      publication.assertParent();
      fd = open(targetPath);
      identity = publication.remember(fd, true);
      options.prepare?.(fd);
      // Unwritten NUL padding keeps even a complete JSON prefix unverifiable
      // until the trailing ownership token has also been written.
      fs.ftruncateSync(fd, Buffer.byteLength(raw));
      fs.writeFileSync(fd, raw, "utf8");
      fs.fsyncSync(fd);
      publication.finish(fd);
    }
    return { fd, identity };
  } catch (error) {
    if (fd !== undefined) {
      try {
        try { publication.cleanup(fd); } finally { fs.closeSync(fd); }
      } catch (cleanupError) {
        throw createSuppressedError(error, cleanupError, "sidecar preparation and cleanup both failed");
      }
    }
    throw error;
  } finally { publication.close(); }
}

export async function createSidecarFile<T extends { fd: number; close(): Promise<void>; writeFile(data: string, encoding: BufferEncoding): Promise<void> }>(
  targetPath: string, raw: string, open: (pathname: string) => Promise<T>,
  options: SidecarPublicationOptions = {},
): Promise<{ handle: T; identity: BigIntStats }> {
  const publication = new SidecarPublication(targetPath, raw, options);
  let handle: T | undefined;
  try {
    publication.assertParent();
    handle = await open(publication.temporaryPath);
    let identity = publication.remember(handle.fd);
    options.prepare?.(handle.fd);
    await handle.writeFile(raw, "utf8");
    // Only the private stage can yield without extending the visible, unregistered lock window.
    await (publication.flush?.flushDarwin?.(handle.fd, false) ?? syncFile(handle.fd));
    const admission = sidecarPublicationAdmission.getStore();
    if (admission?.raw === raw) admission.assertCurrent();
    if (!publication.publish(handle.fd)) {
      publication.removeTemporary(handle.fd);
      const stagedHandle = handle;
      handle = undefined;
      await stagedHandle.close();
      publication.assertParent();
      if (admission?.raw === raw) admission.assertCurrent();
      handle = await open(targetPath);
      identity = publication.remember(handle.fd, true);
      options.prepare?.(handle.fd);
      fs.ftruncateSync(handle.fd, Buffer.byteLength(raw));
      await handle.writeFile(raw, "utf8");
      fs.fsyncSync(handle.fd);
      publication.finish(handle.fd);
    }
    return { handle, identity };
  } catch (error) {
    if (handle) {
      try {
        try { publication.cleanup(handle.fd); } finally { await handle.close(); }
      } catch (cleanupError) {
        throw createSuppressedError(cleanupError, error, "sidecar preparation and cleanup both failed");
      }
    }
    throw error;
  } finally { publication.close(); }
}
