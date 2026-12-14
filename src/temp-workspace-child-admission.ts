import fsSync, { type BigIntStats, type Stats } from "node:fs";
import { inspectDirectoryIdentitySync, observeDirectoryIdentitySync } from "./directory-guard.js";
import { pinNodeDirectoryForMode, pinNodeDirectoryForModeSync } from "./directory-mode-node.js";
import { FsSafeError } from "./errors.js";
import { fileIdentityMismatchError, inspectFileIdentitySync } from "./strict-file-identity.js";
import type { TempWorkspaceRootAdmission } from "./temp-workspace-admission.js";
import { classifyTempWorkspaceOwner, hasTrustedAndroidTempAncestorGroup, warnUnmappedTempWorkspaceAncestor } from "./temp-workspace-ownership.js";
import { privateTempDirectoryFix, tempDirectoryMode } from "./temp-directory-diagnostics.js";

export type TempWorkspaceIdentity = Readonly<{ dev: bigint; ino: bigint }>;
export type TempWorkspaceNumericIdentity = Readonly<{ dev: number; ino: number }>;
export type TempWorkspaceIdentityStat = BigIntStats | Stats;

export const TEMP_WORKSPACE_NUMERIC_IDENTITY_REPLAY =
  process.platform === "linux" || process.platform === "android" || process.platform === "darwin";

export function projectTempWorkspaceNumericIdentity(
  identity: TempWorkspaceIdentity,
): TempWorkspaceNumericIdentity | undefined {
  const dev = Number(identity.dev);
  const ino = Number(identity.ino);
  if (
    !Number.isSafeInteger(dev) || dev < 0 || BigInt(dev) !== identity.dev ||
    !Number.isSafeInteger(ino) || ino < 0 || BigInt(ino) !== identity.ino
  ) {
    return undefined;
  }
  return Object.freeze({ dev, ino });
}

function inspectNumericIdentity(
  current: Stats,
  expected: TempWorkspaceNumericIdentity,
): Stats {
  if (
    !Number.isSafeInteger(current.dev) || current.dev < 0 || current.dev !== expected.dev ||
    !Number.isSafeInteger(current.ino) || current.ino < 0 || current.ino !== expected.ino
  ) {
    throw fileIdentityMismatchError();
  }
  return current;
}

export function inspectTempWorkspaceDescriptorIdentitySync(
  fd: number,
  expected: TempWorkspaceIdentity,
  numeric: TempWorkspaceNumericIdentity | undefined,
): TempWorkspaceIdentityStat {
  // A malformed or mismatched numeric observation is definite and never
  // retried. Unsafe receipts and other platforms retain exact replay.
  if (TEMP_WORKSPACE_NUMERIC_IDENTITY_REPLAY && numeric) {
    return inspectNumericIdentity(fsSync.fstatSync(fd), numeric);
  }
  return inspectFileIdentitySync(() => fsSync.fstatSync(fd, { bigint: true }), expected);
}

export function inspectTempWorkspaceDirectoryIdentitySync(
  dir: string,
  expected: TempWorkspaceIdentity,
  numeric: TempWorkspaceNumericIdentity | undefined,
): TempWorkspaceIdentityStat {
  if (TEMP_WORKSPACE_NUMERIC_IDENTITY_REPLAY && numeric) {
    return inspectNumericIdentity(observeDirectoryIdentitySync(dir), numeric);
  }
  return inspectFileIdentitySync(
    () => observeDirectoryIdentitySync(dir, { bigint: true }),
    expected,
  );
}

export function validateTempWorkspaceDirMode(mode: number): void {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new FsSafeError("insecure-permissions", "temp workspace dirMode must be permission bits");
  }
  if (process.platform !== "win32" && (mode & 0o022) !== 0) {
    throw new FsSafeError("insecure-permissions", "temp workspace must not be group/world writable");
  }
}

let warnedTrustedWritableAncestor = false;

function warnTrustedWritableAncestor(): void {
  if (warnedTrustedWritableAncestor) return;
  warnedTrustedWritableAncestor = true;
  process.emitWarning(
    "Temp workspace ancestor write protection is bypassed by trustedWritableAncestors; external isolation must prevent untrusted writers, including same-UID processes, from replacing the directory ancestry for the workspace lifetime.",
    { code: "FS_SAFE_TRUSTED_WRITABLE_ANCESTOR", type: "FsSafeWarning" },
  );
}

export function assertTrustedTempWorkspaceDirectory(
  stat: Pick<BigIntStats, "uid" | "gid" | "mode"> | Pick<Stats, "uid" | "gid" | "mode">,
  uid: number | undefined,
  privateDirectory: boolean,
  dir: string,
  allowWritableAncestor = false,
): void {
  if (uid === undefined) return;
  const ownership = classifyTempWorkspaceOwner(stat, uid);
  if (ownership === "foreign" || (privateDirectory && ownership !== "user")) {
    throw new FsSafeError("not-owned", `temp workspace directory ${JSON.stringify(dir)} has an untrusted owner uid ${stat.uid}; expected uid ${uid}${privateDirectory || uid === 0 ? "" : " or root uid 0"}; ${privateTempDirectoryFix(uid)}`);
  }
  // Unmapped host owners are unverifiable; trust the host directory hierarchy.
  // Admit sticky ancestors so PrivateUsers keeps host /tmp and PrivateTmp usable.
  // Leaf roots stay euid-owned/private. Only explicitly trusted ancestors may
  // rely on external isolation instead of sticky protection against other writers.
  const writeMask = !privateDirectory && hasTrustedAndroidTempAncestorGroup(stat, uid, ownership)
    ? 0o002 : 0o022;
  const writable = typeof stat.mode === "bigint"
    ? (stat.mode & BigInt(writeMask)) !== 0n
    : Number.isSafeInteger(stat.mode) && stat.mode >= 0 && (stat.mode & writeMask) !== 0;
  const sticky = typeof stat.mode === "bigint"
    ? (stat.mode & 0o1000n) !== 0n
    : Number.isSafeInteger(stat.mode) && stat.mode >= 0 && (stat.mode & 0o1000) !== 0;
  if (typeof stat.mode !== "bigint" && (!Number.isSafeInteger(stat.mode) || stat.mode < 0)) {
    throw new FsSafeError("insecure-permissions", `temp workspace directory ${JSON.stringify(dir)} permissions are invalid; ${privateTempDirectoryFix(uid)}`);
  }
  if (writable && (privateDirectory || (!sticky && !allowWritableAncestor))) {
    throw new FsSafeError(
      "insecure-permissions",
      privateDirectory
        ? `temp workspace directory ${JSON.stringify(dir)} has group/world-writable mode ${tempDirectoryMode(stat.mode)}; root and child must not be group/world writable, even with the sticky bit; ${privateTempDirectoryFix(uid)}`
        : `temp workspace ancestor ${JSON.stringify(dir)} has group/world-writable mode ${tempDirectoryMode(stat.mode)} without sticky protection (sticky bit missing); have its administrator restore safe permissions (1777 for a shared system temp directory), or move the private root under trusted ancestors`,
    );
  }
  if (!privateDirectory && writable && !sticky && allowWritableAncestor) warnTrustedWritableAncestor();
  if (ownership === "unmapped") warnUnmappedTempWorkspaceAncestor();
}

const WINDOWS = process.platform === "win32";

export function assertTempWorkspaceChildState(
  stat: BigIntStats | Stats,
  ownerUid: number | undefined,
  dir: string,
): void {
  const exactIdentity = typeof stat.dev === "bigint" && typeof stat.ino === "bigint" &&
    (!WINDOWS || (stat.dev !== 0n && stat.ino !== 0n));
  const safeNumericIdentity = TEMP_WORKSPACE_NUMERIC_IDENTITY_REPLAY &&
    typeof stat.dev === "number" && Number.isSafeInteger(stat.dev) && stat.dev >= 0 &&
    typeof stat.ino === "number" && Number.isSafeInteger(stat.ino) && stat.ino >= 0;
  if (!exactIdentity && !safeNumericIdentity) {
    throw new FsSafeError("path-mismatch", "temp workspace child identity could not be verified");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new FsSafeError("not-file", `temp workspace child ${JSON.stringify(dir)} ${stat.isSymbolicLink() ? "is a symbolic link" : "is not a directory"}; ${privateTempDirectoryFix(ownerUid)}`);
  }
  assertTrustedTempWorkspaceDirectory(stat, ownerUid, true, dir);
}

export function validateInitialTempWorkspaceChild(
  stat: BigIntStats,
  ownerUid: number | undefined,
  mode: number,
  dir: string,
): boolean {
  assertTempWorkspaceChildState(stat, ownerUid, dir);
  return !childHasRequestedMode(stat, mode);
}

export function childHasRequestedMode(stat: BigIntStats | Stats, mode: number): boolean {
  // Windows st_mode does not establish ACL privacy. Creation still validates
  // the exact named object, while the supplied root's ACL remains caller trust.
  return WINDOWS || (typeof stat.mode === "bigint"
    ? Number(stat.mode & 0o7777n)
    : stat.mode & 0o7777) === (mode & 0o7777);
}

async function initializeTempWorkspaceChildMode(
  dir: string,
  expected: BigIntStats,
  parent: TempWorkspaceRootAdmission,
  mode: number,
): Promise<void> {
  parent.assertCurrent();
  const owner = await pinNodeDirectoryForMode(dir, {
    expectedIdentity: expected,
    ownerUid: parent.ownerUid,
  });
  try {
    await owner.apply(mode, { check: parent.assertCurrent });
    const current = inspectDirectoryIdentitySync(dir, expected);
    validateAdmittedTempWorkspaceChild(current, parent.ownerUid, mode, dir);
    parent.assertCurrent();
  } finally {
    await owner.close();
  }
}

export function admitTempWorkspaceChild(
  dir: string,
  expected: BigIntStats,
  parent: TempWorkspaceRootAdmission,
  mode: number,
): Promise<void> | undefined {
  if (!validateInitialTempWorkspaceChild(expected, parent.ownerUid, mode, dir)) return undefined;
  return initializeTempWorkspaceChildMode(dir, expected, parent, mode);
}

export function admitTempWorkspaceChildSync(
  dir: string,
  expected: BigIntStats,
  parent: TempWorkspaceRootAdmission,
  mode: number,
): void {
  if (!validateInitialTempWorkspaceChild(expected, parent.ownerUid, mode, dir)) return;
  parent.assertCurrent();
  const owner = pinNodeDirectoryForModeSync(dir, {
    expectedIdentity: expected,
    ownerUid: parent.ownerUid,
  });
  try {
    owner.apply(mode, parent.assertCurrent);
    const current = inspectDirectoryIdentitySync(dir, expected);
    validateAdmittedTempWorkspaceChild(current, parent.ownerUid, mode, dir);
    parent.assertCurrent();
  } finally {
    owner.close();
  }
}

export function validateAdmittedTempWorkspaceChild(
  current: TempWorkspaceIdentityStat,
  ownerUid: number | undefined,
  mode: number,
  dir: string,
): void {
  assertTempWorkspaceChildState(current, ownerUid, dir);
  if (!childHasRequestedMode(current, mode)) {
    throw new FsSafeError("path-mismatch", "temp workspace final mode could not be verified");
  }
}
