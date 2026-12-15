import { exactFileIdentity, type ExactFileIdentity } from "./exact-identity.js";
import { FsSafeError } from "./errors.js";
import type { FileIdentityStat } from "./file-identity.js";

export type PublishFileExclusiveSyncFailurePolicy = "rollback" | "preserve";
export type PublishFileExclusiveDirectorySyncFailure = {
  status: "failed";
  code?: string;
};
export type PublishFileExclusiveFailurePhase =
  | "copy-create"
  | "copy-verify"
  | "directory-sync"
  | "hardlink-create"
  | "hardlink-verify"
  | "rename-create"
  | "rename-verify";
export type PublishFileExclusiveCleanup = "removed" | "preserved" | "unknown";
export type PublishFileExclusiveFailureDetails = {
  phase: PublishFileExclusiveFailurePhase;
  targetCreated: boolean;
  targetIdentity?: FileIdentityStat;
  exactTargetIdentity?: ExactFileIdentity;
  cleanup: PublishFileExclusiveCleanup;
  directorySync?: PublishFileExclusiveDirectorySyncFailure;
  fallback?: "link-unlink";
  publication?: "published";
  sourceRemoval?: "not-attempted" | "still-linked" | "unverified" | "removed";
};

export type PublishFailureState = {
  phase: PublishFileExclusiveFailurePhase;
  targetCreated: boolean;
  targetIdentity?: FileIdentityStat;
  exactTargetIdentity?: ExactFileIdentity;
  targetCleanupIdentity?: FileIdentityStat;
  preserveTarget: boolean;
  directorySync?: PublishFileExclusiveDirectorySyncFailure;
  fallback?: PublishFileExclusiveFailureDetails["fallback"];
  sourceRemoval?: PublishFileExclusiveFailureDetails["sourceRemoval"];
};

export function rememberCreatedTarget(
  state: PublishFailureState,
  identity: FileIdentityStat,
  phase: PublishFileExclusiveFailurePhase,
): void {
  state.targetCreated = true;
  const observed = { dev: identity.dev, ino: identity.ino };
  state.exactTargetIdentity = exactFileIdentity(observed);
  state.targetIdentity = { dev: Number(observed.dev), ino: Number(observed.ino) };
  state.targetCleanupIdentity = observed;
  state.phase = phase;
}

export function publicationFailure(
  error: unknown,
  state: PublishFailureState,
  cleanup: PublishFileExclusiveCleanup,
): FsSafeError {
  const cause = error instanceof Error ? error : new Error(String(error));
  const details: PublishFileExclusiveFailureDetails = {
    phase: state.phase,
    targetCreated: state.targetCreated,
    ...(state.exactTargetIdentity ? { exactTargetIdentity: state.exactTargetIdentity } : {}),
    ...(state.targetIdentity ? { targetIdentity: state.targetIdentity } : {}),
    ...(state.directorySync ? { directorySync: state.directorySync } : {}),
    ...(state.fallback ? { fallback: state.fallback, publication: "published" as const, sourceRemoval: state.sourceRemoval } : {}),
    cleanup,
  };
  return new FsSafeError(
    error instanceof FsSafeError ? error.code : "helper-failed",
    `exclusive file publication failed during ${state.phase}: ${cause.message}`,
    { cause, details },
  );
}

export function directorySyncFailure(
  error: unknown,
): PublishFileExclusiveDirectorySyncFailure {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? { status: "failed", code } : { status: "failed" };
}
