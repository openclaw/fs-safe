import { exactFileIdentity, type ExactFileIdentity } from "./exact-identity.js";
import fs from "node:fs";
import path from "node:path";
import { runAsync, runSync, wait, type Procedure } from "./atomic-io.js";
import {
  resolveRootPathSyncWithCanonicalRootObservation,
  resolveRootPathWithCanonicalRootObservation,
  type ResolvedRootPath,
} from "./root-path.js";
import type { PathAliasPolicy } from "./path-policy.js";
import { readSymlinkResolution, type SymlinkPolicy } from "./root-symlink-policy.js";
import {
  isExpectedPathError,
  openPinnedFileSync,
  openPinnedFile,
  type PinnedOpenSyncAllowedType,
  type PinnedOpenSyncFailureReason,
} from "./pinned-open.js";
import { assertNoWindowsPathAlias } from "./windows-path-alias.js";
import { FsSafeError } from "./errors.js";
import { ownFileDescriptorSync, type OwnedFileDescriptorSync } from "./create-owned-file.js";
import {
  createRootFileFinalAdmission,
  createRootFileFinalAdmissionAsync,
  observeCanonicalRoot,
  observeCanonicalRootAsync,
  type CanonicalRootObservation,
} from "./root-file-final-admission.js";

type BoundaryReadFs = Pick<
  typeof fs,
  | "closeSync"
  | "constants"
  | "fstatSync"
  | "lstatSync"
  | "openSync"
  | "readFileSync"
  | "realpathSync"
>;

export type RootFileOpenFailureReason = PinnedOpenSyncFailureReason | "validation";

export type RootFileOpenResult =
  | { ok: true; path: string; fd: number; stat: fs.Stats; exactIdentity: ExactFileIdentity; rootRealPath: string; close?: () => void }
  | { ok: false; reason: RootFileOpenFailureReason; error?: unknown };

export type RootFileOpenFailure = Extract<RootFileOpenResult, { ok: false }>;

export type OpenRootFileSyncParams = {
  absolutePath: string;
  rootPath: string;
  boundaryLabel: string;
  rootRealPath?: string;
  maxBytes?: number;
  rejectHardlinks?: boolean;
  rejectSymlinks?: boolean;
  symlinks?: SymlinkPolicy;
  allowedType?: PinnedOpenSyncAllowedType;
  skipLexicalRootCheck?: boolean;
  ioFs?: BoundaryReadFs;
};

export type OpenRootFileParams = OpenRootFileSyncParams & {
  aliasPolicy?: PathAliasPolicy;
};

type ResolutionInput = Parameters<typeof resolveRootPathWithCanonicalRootObservation>[0];
type RootFileResolution = RootFileOpenFailure | {
  filePath: string;
  resolvedPath: string;
  boundaryLabel: string;
  root: Extract<CanonicalRootObservation, { ok: true }>;
};

type RootFileOpenSettings = Pick<OpenRootFileSyncParams,
  "maxBytes" | "rejectHardlinks" | "allowedType"> & {
  ioFs: BoundaryReadFs;
  admittedFile?: OwnedFileDescriptorSync;
  rejectLeafSymlinks?: boolean;
};

export function canUseRootFileOpen(ioFs: typeof fs): boolean {
  if (
    typeof ioFs.openSync !== "function" ||
    typeof ioFs.closeSync !== "function" ||
    typeof ioFs.fstatSync !== "function" ||
    typeof ioFs.lstatSync !== "function" ||
    typeof ioFs.realpathSync !== "function" ||
    typeof ioFs.readFileSync !== "function"
  ) return false;
  const constants = ioFs.constants;
  return typeof constants === "object" && constants !== null;
}

function absoluteRootFilePath(filePath: string): string {
  if (path.isAbsolute(filePath)) return filePath;
  const drive = path.parse(filePath).root;
  const base = drive ? path.resolve(drive) : process.cwd();
  return `${base}${path.sep}${filePath.slice(drive.length)}`;
}

function snapshotResolution(
  params: OpenRootFileParams,
  rawAbsolutePath: string,
  includeAliasPolicy: boolean,
): ResolutionInput {
  const absolutePath = absoluteRootFilePath(rawAbsolutePath);
  assertNoWindowsPathAlias(absolutePath);
  const rootPath = params.rootPath;
  const rootCanonicalPath = params.rootRealPath;
  const boundaryLabel = params.boundaryLabel;
  const alias = includeAliasPolicy ? params.aliasPolicy : undefined;
  const policy = alias == null ? undefined : {
    allowFinalSymlinkForUnlink: alias.allowFinalSymlinkForUnlink,
    allowFinalHardlinkForUnlink: alias.allowFinalHardlinkForUnlink,
  };
  return {
    absolutePath, rootPath, rootCanonicalPath, boundaryLabel,
    ...(includeAliasPolicy ? { policy } : {}),
    ...readSymlinkResolution(params.symlinks ?? (params.rejectSymlinks === false ? "follow-within-root" : "reject")),
    skipLexicalRootCheck: params.skipLexicalRootCheck,
  };
}

function snapshotOpenSettings(params: OpenRootFileSyncParams, ioFs: BoundaryReadFs): RootFileOpenSettings {
  return { maxBytes: params.maxBytes, rejectHardlinks: params.rejectHardlinks, allowedType: params.allowedType, ioFs };
}

export function openRootFileSync(params: OpenRootFileSyncParams): RootFileOpenResult {
  const ioFs = params.ioFs ?? fs;
  const rawAbsolutePath = params.absolutePath;
  let resolved: RootFileResolution;
  try {
    const input = snapshotResolution(params, rawAbsolutePath, false);
    let root: CanonicalRootObservation | undefined;
    const resolvedPath = resolveRootPathSyncWithCanonicalRootObservation(input, canonical => {
      root = observeCanonicalRoot(ioFs, canonical);
    });
    resolved = mapResolvedRootPath(input, resolvedPath, root);
  } catch (error) {
    resolved = toBoundaryValidationError(error);
  }
  return runSync(finalizeRootFileOpen(resolved, snapshotOpenSettings(params, ioFs), false));
}

export function matchRootFileOpenFailure<T>(
  failure: RootFileOpenFailure,
  handlers: {
    path?: (failure: RootFileOpenFailure) => T;
    validation?: (failure: RootFileOpenFailure) => T;
    io?: (failure: RootFileOpenFailure) => T;
    fallback: (failure: RootFileOpenFailure) => T;
  },
): T {
  const reason = failure.reason;
  if (reason === "path" || reason === "validation" || reason === "io") {
    const handler = handlers[reason];
    if (handler) return Reflect.apply(handler, handlers, [failure]);
  }
  return handlers.fallback(failure);
}

function* finalizeRootFileOpen(
  resolved: RootFileResolution,
  settings: RootFileOpenSettings,
  asynchronous: boolean,
): Procedure<RootFileOpenResult> {
  if ("ok" in resolved) return resolved;
  const { filePath, resolvedPath, root, boundaryLabel } = resolved;
  const rejectHardlinks = settings.rejectHardlinks ?? true;
  const opened = asynchronous
    ? yield* wait(openPinnedFile({
        ...settings, filePath, resolvedPath, rejectHardlinks,
        finalAdmission: createRootFileFinalAdmissionAsync(root, boundaryLabel, rejectHardlinks),
      }))
    : openPinnedFileSync({
        ...settings, filePath, resolvedPath, rejectHardlinks,
        finalAdmission: createRootFileFinalAdmission(settings.ioFs, root, boundaryLabel, rejectHardlinks),
      });
  if (!opened.ok) return opened;
  return {
    ok: true,
    path: opened.path,
    fd: opened.fd,
    stat: opened.stat,
    exactIdentity: exactFileIdentity(opened.identity),
    rootRealPath: root.path,
    ...(opened.close ? { close: opened.close } : {}),
  };
}

/** Internal retained-root adapter; the native opener owns component admission. */
export function openRootFileWithRetainedRootSync(
  params: OpenRootFileSyncParams,
  root: Extract<CanonicalRootObservation, { ok: true }>,
  admittedFd: number,
  closeFd: (fd: number) => void,
): RootFileOpenResult {
  return runSync(finalizeRootFileOpen({
    filePath: params.absolutePath, resolvedPath: params.absolutePath, root, boundaryLabel: params.boundaryLabel,
  }, {
    ...snapshotOpenSettings(params, fs),
    admittedFile: ownFileDescriptorSync(admittedFd, closeFd), rejectLeafSymlinks: true,
  }, false));
}

export async function openRootFile(
  params: OpenRootFileParams,
): Promise<RootFileOpenResult> {
  const ioFs = params.ioFs ?? fs;
  // Windows sharing and explicit synchronous adapters retain their existing owner.
  const asynchronous = process.platform !== "win32" && ioFs === fs;
  const rawAbsolutePath = params.absolutePath;
  let input: ResolutionInput | RootFileOpenFailure;
  try {
    input = snapshotResolution(params, rawAbsolutePath, true);
  } catch (error) {
    input = toBoundaryValidationError(error);
  }
  const settings = snapshotOpenSettings(params, ioFs);
  let resolved: RootFileResolution;
  if ("ok" in input) {
    resolved = input;
  } else {
    try {
      let root: CanonicalRootObservation | undefined;
      const resolvedPath = await resolveRootPathWithCanonicalRootObservation(input, asynchronous
        ? async canonical => { root = await observeCanonicalRootAsync(canonical); }
        : canonical => { root = observeCanonicalRoot(ioFs, canonical); });
      resolved = mapResolvedRootPath(input, resolvedPath, root);
    } catch (error) {
      resolved = toBoundaryValidationError(error);
    }
  }
  return runAsync(finalizeRootFileOpen(resolved, settings, asynchronous));
}

function toBoundaryValidationError(error: unknown): RootFileOpenFailure {
  return { ok: false, reason: "validation", error };
}

function mapResolvedRootPath(
  input: ResolutionInput,
  resolved: ResolvedRootPath,
  root: CanonicalRootObservation | undefined,
): RootFileResolution {
  if (!root) {
    return toBoundaryValidationError(new FsSafeError(
      "path-mismatch",
      "canonical root identity was not observed",
    ));
  }
  if (!root.ok) {
    const { error } = root;
    if (error instanceof FsSafeError) return toBoundaryValidationError(error);
    return { ok: false, reason: isExpectedPathError(error) ? "path" : "io", error };
  }
  return { filePath: input.absolutePath, resolvedPath: resolved.canonicalPath, boundaryLabel: input.boundaryLabel, root };
}
