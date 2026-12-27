import path from "node:path";
import { inspectDirectoryIdentitySync } from "./directory-guard.js";
import { FsSafeError } from "./errors.js";
import { assertSynchronousCallbackResult } from "./mutation-authority.js";
import { isNotFoundPathError } from "./path.js";
import type { Root } from "./root-impl.js";
import { rootHandleContext } from "./root-handle-context.js";
import { realpathSync } from "./realpath.js";
import { assertNoWindowsPathAlias, pathForWindowsFilesystem } from "./windows-path-alias.js";

export type AnchoredSubtreeDenial = Readonly<{
  version: 1;
  rootDir: string;
  rootReal: string;
  dev: string;
  ino: string;
  prefixes: readonly string[];
}>;

function invalid(): never {
  throw new FsSafeError("invalid-path", "invalid anchored subtree denial");
}

function identity(value: string): bigint {
  if (typeof value !== "string" || value.length > 21 || !/^-?(?:0|[1-9][0-9]*)$/.test(value)) invalid();
  const parsed = BigInt(value);
  if (parsed === 0n || parsed < -(1n << 63n) || parsed > (1n << 64n) - 1n) invalid();
  return parsed;
}

function rootPath(value: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || path.normalize(value) !== value) invalid();
  assertNoWindowsPathAlias(value, "filesystem", "anchored subtree root uses a Windows filesystem namespace alias");
  return value;
}

function relativePrefix(value: string): string {
  if (typeof value !== "string" || value.includes("\\") || value.includes("\0") ||
      value.split("/").some(segment => !segment || segment === "." || segment === "..")) invalid();
  assertNoWindowsPathAlias(value, "relative", "anchored subtree prefix uses a Windows filesystem namespace alias");
  return value;
}

export function snapshotSubtreeDenial(value: AnchoredSubtreeDenial): AnchoredSubtreeDenial {
  if (!value) invalid();
  const { version, rootDir, rootReal, dev, ino, prefixes } = value;
  if (version !== 1 || !Array.isArray(prefixes) || prefixes.length === 0) invalid();
  identity(dev);
  identity(ino);
  return Object.freeze({
    version: 1,
    rootDir: rootPath(rootDir),
    rootReal: rootPath(rootReal),
    dev,
    ino,
    prefixes: Object.freeze([...new Set(prefixes.map(relativePrefix))]),
  });
}

export function assertSubtreeDenialAnchor(value: AnchoredSubtreeDenial): void {
  const expected = { dev: identity(value.dev), ino: identity(value.ino) };
  try {
    inspectDirectoryIdentitySync(value.rootReal, expected);
    const current = realpathSync.native(pathForWindowsFilesystem(value.rootDir));
    if (current !== value.rootReal) {
      throw new FsSafeError("path-mismatch", "anchored subtree root changed");
    }
    inspectDirectoryIdentitySync(value.rootReal, expected);
  } catch (error) {
    if (error instanceof FsSafeError || !isNotFoundPathError(error)) throw error;
    throw new FsSafeError("path-mismatch", "anchored subtree root is no longer available", { cause: error });
  }
}

export function captureSubtreeDenial(root: Root, prefixes: readonly string[]): AnchoredSubtreeDenial {
  const context = rootHandleContext(root);
  const denial = snapshotSubtreeDenial({
    version: 1,
    rootDir: context.rootDir,
    rootReal: context.rootReal,
    dev: context.rootIdentity.dev.toString(),
    ino: context.rootIdentity.ino.toString(),
    prefixes,
  });
  assertSubtreeDenialAnchor(denial);
  return denial;
}

export function guardSubtreeDenialAnchors(
  assertion: (() => void) | undefined,
  denials: readonly AnchoredSubtreeDenial[] | undefined,
): (() => void) | undefined {
  if (!denials?.length) return assertion;
  return () => {
    for (const denial of denials) assertSubtreeDenialAnchor(denial);
    assertSynchronousCallbackResult(assertion?.(), "assertBeforeMutation");
    for (const denial of denials) assertSubtreeDenialAnchor(denial);
  };
}
