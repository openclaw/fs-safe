import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { runAsync, runSync, wait, type Procedure } from "./atomic-io.js";
import { realpathSync } from "./realpath.js";
import {
  pathForWindowsFilesystem,
  resolvePathPreservingWindowsRoot,
} from "./windows-path-alias.js";

export type WalkEntryKind = "file" | "directory" | "symlink" | "other";
export type WalkSymlinkPolicy = "skip" | "follow" | "include";

export type WalkDirectoryEntry = {
  name: string;
  path: string;
  relativePath: string;
  depth: number;
  kind: WalkEntryKind;
  dirent: fsSync.Dirent;
};

export type WalkDirectoryOptions = {
  maxDepth?: number;
  maxEntries?: number;
  symlinks?: WalkSymlinkPolicy;
  include?: (entry: WalkDirectoryEntry) => boolean;
  descend?: (entry: WalkDirectoryEntry) => boolean;
};

export type AsyncWalkDirectoryOptions = Omit<WalkDirectoryOptions, "include" | "descend"> & {
  include?: (entry: WalkDirectoryEntry) => boolean | Promise<boolean>;
  descend?: (entry: WalkDirectoryEntry) => boolean | Promise<boolean>;
};

export type WalkDirectoryFailure = Pick<
  WalkDirectoryEntry & { error: unknown }, "path" | "relativePath" | "depth" | "error"
>;

export type WalkDirectoryResult = {
  entries: WalkDirectoryEntry[];
  scannedEntryCount: number;
  truncated: boolean;
  // Always present on values returned by the walkers. Optional so existing
  // callers can continue constructing the legacy result shape.
  failedDirs?: WalkDirectoryFailure[];
};

type WalkDirectoryResultWithFailures = WalkDirectoryResult & {
  failedDirs: WalkDirectoryFailure[];
};

function validateWalkBudget(name: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

function validateWalkOptions(options: Pick<WalkDirectoryOptions, "maxDepth" | "maxEntries" | "symlinks">): void {
  validateWalkBudget("maxDepth", options.maxDepth);
  validateWalkBudget("maxEntries", options.maxEntries);
  if (
    options.symlinks !== undefined &&
    !(["skip", "follow", "include"] as const).includes(options.symlinks)
  ) {
    throw new TypeError(`invalid walk symlink policy: ${String(options.symlinks)}`);
  }
}

function isObjectResult(result: unknown): result is object {
  return result !== null &&
    (typeof result === "object" || typeof result === "function");
}

function kindForDirent(dirent: fsSync.Dirent): WalkEntryKind {
  if (dirent.isDirectory()) return "directory";
  if (dirent.isFile()) return "file";
  if (dirent.isSymbolicLink()) return "symlink";
  return "other";
}

function shouldStop(result: WalkDirectoryResult, options: Pick<WalkDirectoryOptions, "maxEntries">): boolean {
  return options.maxEntries !== undefined && result.scannedEntryCount >= Math.max(0, options.maxEntries);
}

function recordFailedDir(
  result: WalkDirectoryResultWithFailures,
  root: string,
  dir: string,
  depth: number,
  error: unknown,
): void {
  const relativePath = path.relative(root, dir);
  result.failedDirs.push({
    path: dir,
    relativePath,
    depth: relativePath === "" ? 0 : depth - 1,
    error,
  });
}

function resolveKind(fullPath: string, dirent: fsSync.Dirent, symlinks: WalkSymlinkPolicy): WalkEntryKind | null {
  const kind = kindForDirent(dirent);
  if (kind !== "symlink") return kind;
  if (symlinks === "skip") return null;
  if (symlinks === "include") return "symlink";
  try {
    const stat = fsSync.statSync(fullPath);
    if (stat.isDirectory()) return "directory";
    if (stat.isFile()) return "file";
  } catch {
    return null;
  }
  return "other";
}

function directoryWalk(rootDir: string, options: AsyncWalkDirectoryOptions, asynchronous: boolean) {
  validateWalkOptions(options);
  const root = resolvePathPreservingWindowsRoot(rootDir);
  const symlinks = options.symlinks ?? "skip";
  const result: WalkDirectoryResultWithFailures = {
    entries: [],
    scannedEntryCount: 0,
    truncated: false,
    failedDirs: [],
  };
  const visitedDirs = new Set<string>();

  function* visit(dir: string, relativeDir: string, depth: number): Procedure<void> {
    if (options.maxDepth !== undefined && depth > options.maxDepth) return;
    const operationPath = pathForWindowsFilesystem(dir);
    let entries: fsSync.Dirent[] = [];
    let handle: fsSync.Dir | undefined;
    try {
      if (depth > 1 && symlinks !== "follow" && fsSync.lstatSync(operationPath).isSymbolicLink()) return;
      const realDir = asynchronous ? realpathSync.native(operationPath) : realpathSync(operationPath);
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);
      if (options.maxEntries === undefined) {
        entries = asynchronous
          ? yield* wait(fs.readdir(operationPath, { withFileTypes: true }))
          : fsSync.readdirSync(operationPath, { withFileTypes: true });
      } else {
        handle = asynchronous ? yield* wait(fs.opendir(operationPath)) : fsSync.opendirSync(operationPath);
      }
    } catch (error) {
      recordFailedDir(result, root, dir, depth, error);
      return;
    }
    const childPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    let index = 0;
    try {
      while (true) {
        let dirent: fsSync.Dirent | null | undefined;
        try {
          if (!handle) dirent = entries[index++];
          else dirent = asynchronous ? yield* wait(handle.read()) : handle.readSync();
        } catch (error) {
          recordFailedDir(result, root, dir, depth, error);
          return;
        }
        if (!dirent) return;
        if (shouldStop(result, options)) {
          result.truncated = true;
          return;
        }
        result.scannedEntryCount += 1;
        const fullPath = childPrefix + dirent.name;
        const kind = resolveKind(fullPath, dirent, symlinks);
        if (!kind) continue;
        const relativePath = relativeDir ? `${relativeDir}${path.sep}${dirent.name}` : dirent.name;
        const entry: WalkDirectoryEntry = { name: dirent.name, path: fullPath, relativePath, depth, kind, dirent };
        // Synchronous decisions must not add a microtask between entries.
        let include: unknown = options.include?.(entry);
        if (asynchronous && isObjectResult(include)) include = yield* wait(include);
        if (include ?? true) result.entries.push(entry);
        if (kind === "directory" && (options.maxDepth === undefined || depth < options.maxDepth)) {
          let descend: unknown = options.descend?.(entry);
          if (asynchronous && isObjectResult(descend)) descend = yield* wait(descend);
          if (!(descend ?? true)) continue;
          const child = visit(fullPath, relativePath, depth + 1);
          if (asynchronous) yield* wait(runAsync(child));
          else yield* child;
          if (result.truncated) return;
        }
      }
    } finally {
      try {
        if (asynchronous) yield* wait(handle?.close());
        else handle?.closeSync();
      } catch (error) {
        recordFailedDir(result, root, dir, depth, error);
      }
    }
  }

  return { result, traversal: visit(root, "", 1) };
}

export function walkDirectorySync(
  rootDir: string,
  options: WalkDirectoryOptions = {},
): WalkDirectoryResultWithFailures {
  const { result, traversal } = directoryWalk(rootDir, options, false);
  runSync(traversal);
  return result;
}

export async function walkDirectory(
  rootDir: string,
  options: AsyncWalkDirectoryOptions = {},
): Promise<WalkDirectoryResultWithFailures> {
  const { result, traversal } = directoryWalk(rootDir, options, true);
  await runAsync(traversal);
  return result;
}
