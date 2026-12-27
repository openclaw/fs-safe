export { copyRootFileSync, createRootFileCopyBatchSync, type RootFileCopyBatchSync, type CopyRootFileSyncOptions, type CopiedRootFileSync } from "./copy-root-file-sync.js";
// Advanced composition surface. These exports are less stable than the focused
// public subpaths; prefer root/json/store/temp/archive unless you are building a
// higher-level primitive.
export { createAsyncLock } from "./async-lock.js";
export { assertPrivateDirectorySync, type CreationParentIdentity } from "./creation-boundary.js";
export {
  createDirectory, createDirectorySync, createDirectoryWithReceipt, createDirectoryWithReceiptSync, createFileSync,
  type CreateDirectoryOptions, type CreationAdmission, type CreationDirectoryReceipt, type CreateFileOptions, type OwnedFileDescriptorSync,
} from "./create.js";
export { copyFileHandle, copyFileDescriptorSync, type CopyFileHandleOptions, type CopyFileDescriptorSyncOptions } from "./file-handle-transfer.js";
export { sameFileContentsSync, type SameFileContentsOptions } from "./file-contents.js";
export type { ZeroRange } from "./zero-ranges.js";
export { overwriteFileHandle, overwriteFileHandleWithAuthority, type OverwriteFileHandleOptions } from "./overwrite-file-handle.js";
export { probePathCaseInsensitiveSync, type ProbePathCaseOptions } from "./path-case.js";
export { resolvePathPrefix, resolvePathPrefixSync, type ResolvedPathPrefix } from "./path-prefix.js";
export { probePathSuffixAliasesSync, type ProbePathSuffixAliasesOptions } from "./path-suffix-aliases.js";
export {
  readDirectoryIdentity,
  assertDirectoryIdentitySync,
  type DirectoryIdentity,
} from "./directory-guard.js";
export {
  stageFileInDirectory,
} from "./native-staged-file.js";
export { retainSymlinkInDirectory } from "./native-staged-symlink.js";
export type {
  StagedSymlink, StagedSymlinkExpected, StagedSymlinkReceipt, PublishedSymlinkReceipt,
  StagedSymlinkPublication, StagedSymlinkRemoval, StagedSymlinkCleanupReceipt,
  StagedSymlinkFailureDetails,
} from "./staged-symlink-types.js";
export type {
  StagedFile,
  StagedFileReceipt,
  PublishedFileReceipt,
  StagedFilePublication,
  StagedFileCleanupReceipt,
  StagedFileFailureDetails,
} from "./staged-file-types.js";
export {
  readFileDescriptorBounded,
  readFileDescriptorBoundedSync,
  readFileHandleBounded,
} from "./bounded-read.js";
export {
  readFileWindowFully,
  readFileWindowFullySync,
  type ReadFileWindowOptions,
} from "./positional-read.js";
export { writeFileWindowFully, type WriteFileWindowOptions } from "./write-file-handle.js";
export {
  assertNoUnsafeDeviceReadPath,
  isUnsafeDeviceReadPath,
  matchUnsafeDeviceReadPath,
  type UnsafeDeviceReadPathMatch,
  type UnsafeDeviceReadPathOptions,
  type UnsafeDeviceReadPathReason,
} from "./device-path.js";
export {
  assertAbsolutePathInput,
  canonicalPathFromExistingAncestor,
  ensureAbsoluteDirectory,
  findExistingAncestor,
  resolveAbsolutePathForRead,
  resolveAbsolutePathForWrite,
  type AbsolutePathSymlinkPolicy,
  type EnsureAbsoluteDirectoryOptions,
  type EnsureAbsoluteDirectoryResult,
  type ResolvedAbsolutePath,
  type ResolvedWritableAbsolutePath,
} from "./absolute-path.js";
export { sameFileIdentity, type FileIdentityStat, type FileIdentityInput, type ExactFileIdentity, type ExactIdentityReceipt } from "./file-identity.js";
export { sanitizeUntrustedFileName } from "./filename.js";
export { pathExists, pathExistsSync } from "./fs.js";
export {
  resolveLocalPathFromRootsSync,
  readLocalFileFromRoots,
  type LocalRootsInputOptions,
  type LocalRootsPathResult,
  type LocalRootsReadResult,
  type ReadLocalFileFromRootsOptions,
  type ResolveLocalPathFromRootsSyncOptions,
} from "./local-roots.js";
export {
  assertNoWindowsNetworkPath,
  basenameFromMediaSource,
  hasEncodedFileUrlSeparator,
  isWindowsDriveLetterPath,
  isWindowsNetworkPath,
  safeFileURLToPath,
  trySafeFileURLToPath,
} from "./local-file-access.js";
export { formatPosixMode } from "./permissions.js";
export {
  configureFsSafeLocks,
  getFsSafeLockConfig,
  type FsSafeLockConfig,
} from "./lock-config.js";
export {
  assertNoHardlinkedFinalPath,
  assertNoPathAliasEscape,
  PATH_ALIAS_POLICIES,
  type PathAliasPolicy,
} from "./path-policy.js";
export {
  openRootFile,
  openRootFileSync,
  canUseRootFileOpen,
  matchRootFileOpenFailure,
  type OpenRootFileParams,
  type OpenRootFileSyncParams,
  type RootFileOpenFailure,
  type RootFileOpenFailureReason,
  type RootFileOpenResult,
} from "./root-file.js";
export { createRootFileOpenBatchSync, type RootFileOpenBatchSync } from "./root-file-open-batch-sync.js";
export {
  ROOT_PATH_ALIAS_POLICIES,
  resolvePathViaExistingAncestorSync,
  resolveRootPath,
  resolveRootPathSync,
  type ResolvedRootPath,
  type RootPathAliasPolicy,
} from "./root-path.js";
export {
  ensureDirectoryWithinRoot,
  pathScope,
  resolveExistingPathsWithinRoot,
  resolvePathWithinRoot,
  resolvePathsWithinRoot,
  resolveStrictExistingPathsWithinRoot,
  resolveWritablePathWithinRoot,
  type PathScope,
  type PathScopeOptions,
  type PathScopeResolveOptions,
} from "./root-paths.js";
export {
  safeDirName,
  safePathSegmentHashed,
  safePathSegmentHashedV2,
  resolveSafeInstallDir,
  assertCanonicalPathWithinBase,
} from "./install-path.js";
export {
  assertNoSymlinkParents,
  assertNoSymlinkParentsSync,
  type AssertNoSymlinkParentsOptions,
} from "./symlink-parents.js";
export { movePathToTrash, type MovePathToTrashOptions } from "./trash.js";
export { withTimeout } from "./timing.js";
export { resolveHomeRelativePath } from "./home-dir.js";
export {
  appendRegularFile,
  appendRegularFileSync,
  readRegularFile,
  readRegularFileSync,
  resolveRegularFileAppendFlags,
  statRegularFile,
  statRegularFileSync,
  type AppendRegularFileOptions,
  type RegularFileStatResult,
} from "./regular-file.js";
export {
  buildRandomTempFilePath,
  sanitizeTempFileName,
  type TempFile,
  tempFile,
  withTempFile,
} from "./temp-target.js";
export {
  writeSiblingTempFile,
  writeViaSiblingTempPath,
  type WriteSiblingTempFileOptions,
  type WriteSiblingTempFileResult,
} from "./sibling-temp.js";
export {
  createIcaclsResetCommand,
  formatIcaclsResetCommand,
  formatWindowsAclSummary,
  inspectWindowsAcl,
  parseIcaclsOutput,
  resolveWindowsUserPrincipal,
  summarizeWindowsAcl,
  type IcaclsResetCommandOptions,
  type PermissionExec,
  type WindowsAclEntry,
  type WindowsAclSummary,
} from "./permissions-windows.js";
export type { PermissionCommandFailure } from "./permission-exec.js";

export { retainFileInDirectory } from "./retained-file.js";
export type {
  RetainedFile, RetainedFileAdmission, RetainedFileExpected, RetainedFileIssue,
  RetainedFileReceipt, RetainedFileResult, RetainFileInDirectoryOptions,
} from "./retained-file-types.js";

export { retainEntryForPublication } from "./entry-publication.js";
export type {
  PublicationIdentity, PublicationParent, RetainEntryForPublicationOptions,
  EntryPublicationReceipt, EntryPublicationIssue, EntryPublicationResult, RetainedEntryPublication,
} from "./entry-publication-types.js";
