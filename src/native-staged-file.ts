import type { DirectoryReceipt } from "./directory-durability.js";
import { assertDarwinCreationAcl, assertPrivateCreationFile } from "./creation-boundary.js";
import { requireNativeBinding } from "./native.js";
import { syncFile, syncFileBestEffort, syncPublicationParent } from "./file-sync.js";
import { randomUUID } from "node:crypto";
import fs, { type BigIntStats, type Stats } from "node:fs";
import path from "node:path";
import type { AnyAsyncDirectoryGuard } from "./directory-guard.js";
import { FsSafeError } from "./errors.js";
import { assertSynchronousCallbackResult, isMutationAuthorityError } from "./mutation-authority.js";
import type { FileIdentityStat } from "./file-identity.js";
import { captureNativeFdClose } from "./native-binding.js";
import { replayPinnedInput, writePinnedInput } from "./pinned-write-input.js";
import { assertNativeStaging, assertStagedFileBasename, nativeStagedFileMode, type NativeStagingBinding, type NativeStageOwner } from "./native-staged-file-metadata.js";
import { assertNativeCopyCompleted, createNativeCopyFile } from "./copy-file-input.js";
import type { PinnedWriteInput, PinnedWriteParams } from "./pinned-write-types.js";
import { assertNativeStagedDirectoryCurrent, openStagedDirectory } from "./staged-directory.js";
import { assertFinalSymlinkRejected } from "./root-symlink-policy.js";
import type { PublishedFileReceipt, StagedFile, StagedFileCleanupReceipt, StagedFileFailureDetails,
  StagedFilePublication, StagedFileReceipt } from "./staged-file-types.js";
import { classifyNativeRenameFailure } from "./native-rename-outcome.js";
import { createStagedFileReceipt, stagedFailure } from "./staged-file-settlement.js";
import { noReplaceUnavailable, rememberNoReplaceUnavailable } from "./native-noreplace.js";
import { isFsSafeNativeRequired } from "./native-config.js";
import { restoreCopyMetadata } from "./copy-metadata.js";
import { annotateNativeOpenError } from "./file-open-error.js";
import { hasErrorCode } from "./file-cleanup.js";
import { reopenRecoveredNativeFile, assertRecoveredPublication, recoverAfterHiddenRenameSync, shouldPrepareDrvfsRecovery, mayPrepareDrvfsRecoveryAtFd } from "./publication-recovery.js";

export { assertNativeStaging, type NativeStagingBinding } from "./native-staged-file-metadata.js";

const NOT_PUBLISHED = Object.freeze({ status: "not-published" as const });
type State =
  | { status: "open" | "closing"; fileFd?: number; publication: StagedFilePublication }
  | { status: "closed"; receipt: StagedFileCleanupReceipt; error?: FsSafeError };

class NativeStagedFile implements StagedFile {
  readonly #owner: NativeStageOwner & { name: string };
  readonly #closeFd: (fd: number) => void;
  readonly #assertBeforeMutation?: () => void;
  readonly #private: boolean;
  readonly #verifyMode: boolean;
  #state: State = { status: "open", publication: NOT_PUBLISHED };
  #receipt?: StagedFileReceipt;
  #recoveryIdentity?: BigIntStats;
  #recoveryContent?: Buffer;
  #recovered = false;
  readonly #prepareRecovery: boolean;
  #publicationTask?: Promise<PublishedFileReceipt>;
  #rejectFinalSymlink = false;
  #unsupportedNoReplace?: FsSafeError;
  #fallbackCleanup?: StagedFileCleanupReceipt["status"];
  #fallbackCleanupError?: { error: unknown };

  constructor(owner: NativeStageOwner) {
    const name = owner.name ?? `.fs-safe-${randomUUID()}.tmp`;
    assertStagedFileBasename(name, owner.portableNames !== false);
    this.#closeFd = captureNativeFdClose(owner.binding);
    this.#owner = { ...owner, name };
    this.#assertBeforeMutation = owner.assertBeforeMutation;
    this.#private = owner.permissionPolicy === "private-creation";
    this.#verifyMode = owner.permissionPolicy !== undefined;
    this.#prepareRecovery = shouldPrepareDrvfsRecovery(owner.allowDrvfsRenameRecovery, owner.directory.identity.dev) &&
      mayPrepareDrvfsRecoveryAtFd(owner.parentFd, owner.directory.identity.dev);
  }

  // The supplied closer owns parentFd even on construction or preparation failure.
  static async create(
    owner: NativeStageOwner,
    input: PinnedWriteInput,
    maxBytes?: number,
  ): Promise<NativeStagedFile> {
    let staged: NativeStagedFile;
    try {
      staged = new NativeStagedFile(owner);
    } catch (error) {
      try {
        owner.closeParentFd(owner.parentFd);
      } catch (closeError) {
        throw new AggregateError([error, closeError], "staged owner construction and close failed");
      }
      throw error;
    }
    if (staged.#prepareRecovery && input.kind === "buffer") {
      staged.#recoveryContent = typeof input.data === "string" ? Buffer.from(input.data, input.encoding) : Buffer.from(input.data);
    }
    await staged.#prepare(input, maxBytes);
    return staged;
  }

  static async write(
    binding: NativeStagingBinding,
    parentFd: number,
    closeParentFd: (fd: number) => void,
    directory: StagedFileReceipt["directory"],
    params: PinnedWriteParams,
    parentGuard: AnyAsyncDirectoryGuard,
    fallback: (input: PinnedWriteInput) => Promise<FileIdentityStat>,
  ): Promise<FileIdentityStat> {
    const exclusive = params.overwrite === false && params.input.kind === "buffer" && params.input.stageBeforePublish === false;
    // This owner never escapes; only the internal verifier borrows its fd.
    await using staged = await NativeStagedFile.create({
      binding, parentFd, closeParentFd, directory, mode: params.mode, sync: params.sync,
      allowDrvfsRenameRecovery: params.allowDrvfsRenameRecovery,
      flush: process.platform === "darwin" && !params.strictFileSync ? binding.flushDarwin : undefined,
      // Public staging uses portable names; existing POSIX writes accept literal names.
      portableNames: false, assertBeforeMutation: params.assertBeforeMutation,
      name: exclusive ? params.basename : undefined, strictFileSync: params.strictFileSync,
      permissionPolicy: params.private ? "private-creation" : params.verifyPosixMode === true ? "mode-only" : undefined,
    }, params.input, params.maxBytes);
    staged.#rejectFinalSymlink = params.rejectFinalSymlink === true;
    if (params.input.kind === "file") await params.input.verifySource();
    if (exclusive) {
      staged.#assertCurrent();
      params.assertBeforeMutation?.();
      if (staged.#verifyMode) staged.#assertCurrent();
    }
    let published: PublishedFileReceipt;
    try {
      const publication = exclusive
        ? staged.#completePublication(params.basename, false, params.onPublished)
        : staged.publish(params.basename, { overwrite: params.overwrite !== false }, params.onPublished);
      published = publication instanceof Promise ? await publication : publication;
    } catch (error) {
      if (!staged.#unsupportedNoReplace || isFsSafeNativeRequired() ||
        (params.input.kind === "file" && params.input.clone === "always")) throw error;
      // Remove only our identity-known stage before re-admitting the JS write.
      // Keep its descriptor alive to replay a one-shot stream in bounded chunks.
      staged.#fallbackCleanup = "failed";
      let removed: StagedFileCleanupReceipt["status"];
      try {
        removed = binding.removeStagedFile(parentFd, staged.#owner.name, staged.#file());
        staged.#fallbackCleanup = removed;
      } catch (cleanupError) {
        staged.#fallbackCleanupError = { error: cleanupError };
        throw error;
      }
      if (removed !== "removed" && removed !== "name-absent") throw error;
      rememberNoReplaceUnavailable(binding, parentFd, staged.#unsupportedNoReplace);
      return await fallback(replayPinnedInput(staged.#file(), params.input));
    }
    const identity = published.staged.identity;
    try {
      if (exclusive) await params.verifyPublished?.(staged.#file(), identity, parentGuard, { fd: parentFd, binding });
      else await params.verifyPublished?.(staged.#file(), identity, parentGuard);
    } catch (error) {
      if (params.overwrite === false && params.input.kind !== "file" && params.input.stageBeforePublish === true) {
        throw stagedFailure("file", error, { phase: "publish", publication: published });
      }
      throw error;
    }
    return { dev: identity.dev, ino: identity.ino };
  }

  get receipt(): StagedFileReceipt {
    if (!this.#receipt) {
      throw new FsSafeError("helper-failed", "staged file preparation is incomplete");
    }
    return this.#receipt;
  }

  #open(): Exclude<State, { status: "closed" }> {
    if (this.#state.status !== "open") {
      throw new FsSafeError("helper-failed", "staged file is closed");
    }
    return this.#state;
  }

  #file(): number {
    const state = this.#open();
    if (state.fileFd === undefined) {
      throw new FsSafeError("helper-failed", "staged file has not been created");
    }
    return state.fileFd;
  }

  #assertNamed(name: string, expectedMode: number): number {
    const fd = this.#file();
    if (this.#recovered) assertRecoveredPublication(fs.fstatSync(fd, { bigint: true }), this.#recoveryIdentity!);
    const mode = !this.#private ? nativeStagedFileMode(this.#owner.binding, this.#owner.parentFd,
      name, fd, this.#verifyMode ? expectedMode : undefined) : undefined;
    if (mode !== undefined) return mode;
    const stat = this.#owner.binding.stagedFileMatches(this.#owner.parentFd, name, fd)
      ? fs.fstatSync(fd, { bigint: true }) : undefined;
    if (!stat || stat.nlink !== 1n) {
      throw new FsSafeError("path-mismatch", "staged entry no longer names the exclusive created file");
    }
    this.#assertPermissions(fd, stat, expectedMode);
    return Number(stat.mode & 0o7777n);
  }

  #assertCurrent(): void {
    if (this.#open().publication.status !== "not-published") {
      throw new FsSafeError("helper-failed", "staged file publication has already been attempted");
    }
    this.#assertDirectory();
    this.#assertNamed(this.#owner.name, 0o600);
  }

  #assertDirectory(): void {
    assertNativeStagedDirectoryCurrent(this.#owner.binding, this.#owner.parentFd, this.#owner.directory);
  }

  #assertPermissions(fd: number, stat: fs.BigIntStats, expectedMode: number): void {
    if (this.#private) assertPrivateCreationFile(stat, fd);
    if (this.#verifyMode && Number(stat.mode & 0o7777n) !== expectedMode) {
      throw new FsSafeError("insecure-permissions", "filesystem did not enforce the staged file mode");
    }
  }

  #assertStagePermissions(fd: number): void {
    this.#assertPermissions(fd, fs.fstatSync(fd, { bigint: true }), 0o600);
  }

  async #prepare(input: PinnedWriteInput, maxBytes?: number): Promise<void> {
    try {
      const mode = this.#owner.mode;
      if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
        throw new FsSafeError("invalid-path", "invalid staged file mode");
      }
      const fileSignal = input.kind === "file" && this.#verifyMode ? input.signal : undefined;
      if (input.kind === "file" && this.#verifyMode) {
        fileSignal?.throwIfAborted();
        if (input.clone === "always") {
          throw new FsSafeError("helper-unavailable", "required cloning cannot verify staged permissions before copying");
        }
      }
      this.#assertDirectory();
      // The exclusive open performs no fallible post-open checks. Store its fd
      // before every subsequent operation, including the first metadata read.
      const state = this.#open();
      if (this.#private) assertDarwinCreationAcl(this.#owner.parentFd, "file");
      this.#assertBeforeMutation?.();
      if (this.#private) assertDarwinCreationAcl(this.#owner.parentFd, "file");
      // Native copying populates its new file before returning its descriptor.
      const copied = input.kind === "file" && !this.#verifyMode
        ? await createNativeCopyFile(this.#owner.binding, input, this.#owner.parentFd, this.#owner.name, maxBytes, path.join(this.#owner.directory.realPath, this.#owner.name))
        : undefined;
      state.fileFd = copied?.fd;
      if (state.fileFd === undefined) {
        this.#assertBeforeMutation?.();
        if (this.#private) assertDarwinCreationAcl(this.#owner.parentFd, "file");
        try {
          state.fileFd = await this.#owner.binding.createStagedFile(this.#owner.parentFd, this.#owner.name);
        } catch (error) {
          annotateNativeOpenError(error, path.join(this.#owner.directory.realPath, this.#owner.name));
          throw error;
        }
      }
      const fd = state.fileFd;
      if (input.kind === "file") assertNativeCopyCompleted(input, copied);
      const assertBeforeChmod = this.#assertBeforeMutation;
      const beforeChmodResult = assertBeforeChmod?.();
      if (this.#private) {
        assertSynchronousCallbackResult(beforeChmodResult, "assertBeforeMutation");
        assertPrivateCreationFile(fs.fstatSync(fd, { bigint: true }), fd);
      }
      fs.fchmodSync(fd, 0o600);
      // Some filesystems report successful chmod without enforcing its mode.
      if (this.#verifyMode) this.#assertStagePermissions(fd);
      const assertBeforeMutation = this.#verifyMode ? () => {
        assertSynchronousCallbackResult(this.#assertBeforeMutation?.(), "assertBeforeMutation");
        fileSignal?.throwIfAborted();
        this.#assertStagePermissions(fd);
      } : this.#assertBeforeMutation;
      if (!copied) await writePinnedInput(fd, input, maxBytes, assertBeforeMutation);
      if (input.kind === "file") restoreCopyMetadata(fd, input.metadata);
      if (this.#verifyMode) this.#assertStagePermissions(fd);
      if (this.#owner.sync !== false) await (this.#owner.strictFileSync ? syncFile(fd) : syncFileBestEffort(fd, this.#owner.flush));
      const stat = fs.fstatSync(fd, { bigint: true });
      this.#receipt = createStagedFileReceipt(this.#owner.directory, this.#owner.name, stat);
      this.#assertCurrent();
    } catch (error) {
      const { receipt: cleanup, error: cleanupError } = this.#finalize();
      if (cleanupError || cleanup.status === "preserved") {
        throw stagedFailure("file", cleanupError
          ? new AggregateError([error, cleanupError], "preparation and cleanup failed") : error,
        { phase: "prepare", publication: cleanup.publication, cleanup });
      }
      throw error;
    }
  }

  async assertCurrent(): Promise<void> {
    this.#assertCurrent();
  }

  publish(basename: string, options: { overwrite: boolean }, onPublished?: PinnedWriteParams["onPublished"]): Promise<PublishedFileReceipt> {
    if (this.#publicationTask) return Promise.reject(stagedFailure("file",
      new FsSafeError("helper-failed", "staged file publication is pending"), { phase: "publish", publication: this.#state.status === "closed" ? this.#state.receipt.publication : this.#state.publication }));
    // Claim the operation before yielding so cleanup cannot recycle a worker's fds.
    return this.#publicationTask = Promise.resolve().then(() => this.#publish(basename, options, onPublished))
      .finally(() => { this.#publicationTask = undefined; });
  }
  async #publish(
    basename: string,
    options: { overwrite: boolean },
    onPublished?: PinnedWriteParams["onPublished"],
  ): Promise<PublishedFileReceipt> {
    const overwrite = options?.overwrite;
    try {
      const state = this.#open();
      assertStagedFileBasename(basename, this.#owner.portableNames !== false);
      if (basename === this.#owner.name || typeof overwrite !== "boolean") {
        throw new FsSafeError("invalid-path", "publication needs a distinct basename and explicit overwrite policy");
      }
      this.#assertCurrent();
      assertFinalSymlinkRejected(path.join(this.#owner.directory.realPath, basename), this.#rejectFinalSymlink);
      this.#assertBeforeMutation?.();
      if (this.#assertBeforeMutation) {
        this.#assertCurrent();
        assertFinalSymlinkRejected(path.join(this.#owner.directory.realPath, basename), this.#rejectFinalSymlink);
      }
      if (this.#prepareRecovery) {
        // Apply restrictive modes before exposing the name or releasing its last fd.
        if ((this.#owner.mode & 0o600) !== 0o600) fs.fchmodSync(this.#file(), this.#owner.mode);
        this.#recoveryIdentity = fs.fstatSync(this.#file(), { bigint: true });
      }
      try {
        if (overwrite) {
          await this.#owner.binding.renameReplaceAsync(this.#owner.parentFd, this.#owner.name, this.#owner.parentFd, basename);
        } else {
          await this.#owner.binding.renameNoReplaceAsync(this.#owner.parentFd, this.#owner.name, this.#owner.parentFd, basename);
        }
      } catch (error) {
        // Record before inspecting metadata, whose getters can reenter cleanup.
        state.publication = Object.freeze({ status: "indeterminate", basename, overwrite });
        // Linux VFS and rename(2): unsupported flags return EINVAL; ENOSYS
        // means no syscall. A regular file renamed to a distinct sibling cannot
        // hit the directory-into-itself EINVAL case. Nothing was published.
        const unavailable = !overwrite ? noReplaceUnavailable(error, "publication", true) : undefined;
        if (unavailable && this.#state === state && state.status === "open") {
          state.publication = NOT_PUBLISHED;
          this.#unsupportedNoReplace = unavailable;
          throw unavailable;
        }
        // Only explicit pre-dispatch provenance can rule out a committed rename.
        if (classifyNativeRenameFailure(error) === "uncommitted") {
          state.publication = NOT_PUBLISHED;
        }
        throw error;
      }
      const publication = this.#completePublication(basename, overwrite, onPublished);
      return publication instanceof Promise ? await publication : publication;
    } catch (error) {
      if (isMutationAuthorityError(error)) throw error;
      // Closure rejects further use, not the recorded outcome of an earlier publication.
      const publication = this.#state.status === "closed"
        ? this.#state.receipt.publication
        : this.#state.publication;
      throw stagedFailure("file", error, { phase: "publish", publication });
    }
  }

  #completePublication(basename: string, overwrite: boolean, onPublished?: PinnedWriteParams["onPublished"]): PublishedFileReceipt | Promise<PublishedFileReceipt> {
    // Record complete content before fallible post-publication verification.
    const receipt: PublishedFileReceipt = Object.freeze({ status: "published", staged: this.receipt, basename, overwrite });
    this.#open().publication = receipt;
    onPublished?.(receipt.staged.identity);
    const stagedMode = this.#publishedMode(basename);
    this.#assertDirectory();
    // Keep contents private until the name passes its identity fence. Mode
    // changes use the owned fd, including for final mode 000.
    const fd = this.#file();
    if (this.#owner.mode !== 0o600 || stagedMode !== 0o600) fs.fchmodSync(fd, this.#owner.mode);
    if (this.#recovered) this.#recoveryIdentity!.mode = (this.#recoveryIdentity!.mode & ~0o7777n) | BigInt(this.#owner.mode);
    // Content was synced during preparation. A lost chmod leaves 0600, no wider
    // than modes retaining owner rw; restrictive modes still need a durable correction.
    const verify = () => {
      this.#assertNamed(basename, this.#owner.mode);
      this.#assertDirectory();
      return receipt;
    };
    if (this.#owner.sync === false) return verify();
    return Promise.resolve().then(async () => {
      if ((this.#owner.mode & 0o600) !== 0o600 || (stagedMode & ~this.#owner.mode) !== 0) {
        await (this.#owner.strictFileSync ? syncFile(fd) : syncFileBestEffort(fd, this.#owner.flush));
      }
      await syncPublicationParent(this.#owner.parentFd, fd, this.#owner.flush);
      return verify();
    });
  }

  #publishedMode(basename: string): number {
    try {
      return this.#assertNamed(basename, this.#recoveryIdentity ? Number(this.#recoveryIdentity.mode & 0o7777n) : 0o600);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT") || !this.#recoveryIdentity) throw error;
      const state = this.#open();
      const fd = this.#file();
      return recoverAfterHiddenRenameSync({
        parentFd: this.#owner.parentFd,
        closeWriter: () => { state.fileFd = undefined; this.#closeFd(fd); this.#assertDirectory(); },
        reopen: () => {
          state.fileFd = reopenRecoveredNativeFile(this.#owner.binding, this.#owner.parentFd,
            basename, this.#recoveryIdentity!, this.#recoveryContent);
          this.#recovered = true;
          return Number(this.#recoveryIdentity!.mode & 0o7777n);
        },
      });
    }
  }

  #finalize(): Extract<State, { status: "closed" }> {
    if (this.#state.status === "closed") {
      return this.#state;
    }
    const state = this.#open();
    // Consume descriptor authority before native calls or diagnostic getters can reenter.
    state.status = "closing";
    let outcome: StagedFileCleanupReceipt["status"] = "not-needed";
    const errors: unknown[] = [];
    if (state.publication.status === "indeterminate") {
      outcome = "preserved";
    } else if (this.#fallbackCleanup) {
      outcome = this.#fallbackCleanup;
      if (this.#fallbackCleanupError) errors.push(this.#fallbackCleanupError.error);
    } else if (state.publication.status === "not-published" && state.fileFd !== undefined) {
      try {
        outcome = this.#owner.binding.removeStagedFile(this.#owner.parentFd, this.#owner.name, state.fileFd);
      } catch (error) {
        outcome = "failed";
        errors.push(error);
      }
    }
    let resources: StagedFileCleanupReceipt["resources"] = "closed";
    for (const [fd, closeFd] of [
      [state.fileFd, this.#closeFd],
      [this.#owner.parentFd, this.#owner.closeParentFd],
    ] as const) {
      if (fd === undefined) {
        continue;
      }
      try {
        closeFd(fd);
      } catch (error) {
        resources = "close-failed";
        errors.push(error);
      }
    }
    const receipt = Object.freeze({
      temporaryBasename: this.#owner.name,
      publication: state.publication,
      status: outcome,
      resources,
    });
    const error = errors.length ? stagedFailure(
      "file",
      errors.length === 1 ? errors[0] : new AggregateError(errors, "staged cleanup failed"),
      { phase: "cleanup", publication: state.publication, cleanup: receipt },
    ) : undefined;
    this.#state = { status: "closed", receipt, error };
    return this.#state;
  }

  async cleanup(): Promise<StagedFileCleanupReceipt> {
    if (this.#publicationTask) await this.#publicationTask.catch(() => {});
    const closed = this.#finalize();
    if (closed.error) {
      throw closed.error;
    }
    return closed.receipt;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    const cleanup = await this.cleanup();
    if (cleanup.status === "preserved") {
      throw new FsSafeError("not-removable", "staged cleanup preserved an unverified entry", {
        details: { phase: "cleanup", publication: cleanup.publication, cleanup } satisfies StagedFileFailureDetails,
      });
    }
  }
}

export const createNativeStage: (...args: Parameters<typeof NativeStagedFile.create>) => Promise<StagedFile> =
  NativeStagedFile.create;
export const writeNativeStage = NativeStagedFile.write;

export async function stageFileInDirectory(options: {
  directory: string | DirectoryReceipt<Stats | BigIntStats>;
  content: string | Uint8Array;
  allowDrvfsRenameRecovery?: boolean;
  /** Published mode; the unpublished stage stays at 0600. Defaults to 0600. */
  mode?: number;
}): Promise<StagedFile> {
  if (process.platform !== "linux" && process.platform !== "android" && process.platform !== "darwin") {
    throw new FsSafeError("unsupported-platform", "retained-directory staging requires Linux, Android or macOS");
  }
  const binding = requireNativeBinding();
  assertNativeStaging(binding);
  const input = { kind: "buffer" as const, data: Buffer.from(options.content) };
  const mode = options.mode ?? 0o600;
  const parent = openStagedDirectory(options.directory);
  return await createNativeStage({
    binding, parentFd: parent.fd, closeParentFd: fs.closeSync,
    directory: parent.receipt, mode, permissionPolicy: "mode-only",
    allowDrvfsRenameRecovery: options.allowDrvfsRenameRecovery,
  }, input);
}
