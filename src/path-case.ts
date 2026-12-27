import { randomUUID } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { assertDirectoryIdentitySync, inspectDirectoryIdentitySync } from "./directory-guard.js";
import { sameFileIdentityForCleanup } from "./file-identity.js";
import { isNotFoundPathError } from "./path.js";
import { realpathSync } from "./realpath.js";
import { writeTempFile } from "./replace-file-descriptor.js";
import { AtomicIo, runSync } from "./atomic-io.js";
import { AtomicTempOwner } from "./replace-file-temp-owner.js";
import { inspectFileIdentitySync } from "./strict-file-identity.js";

export type ProbePathCaseOptions = {
  /** Allow an exclusively created empty probe when existing entries provide no answer. Defaults to true. */
  allowTemporaryProbe?: boolean;
};

function swapAsciiCase(value: string): string {
  return value.replace(/[A-Za-z]/g, character => {
    const lower = character.toLowerCase();
    return character === lower ? character.toUpperCase() : lower;
  });
}

function observePathNamePair(
  originalPath: string,
  alternatePath: string,
  names?: ReadonlySet<string>,
): boolean | undefined {
  let parents: { pathname: string; real: string; identity: BigIntStats }[];
  let original: BigIntStats | undefined;
  let other: BigIntStats | undefined;
  let observed = false;
  try {
    parents = [originalPath, alternatePath].map(file => {
      const pathname = path.dirname(file);
      const real = realpathSync.native(pathname);
      return { pathname, real, identity: inspectDirectoryIdentitySync(real) };
    });
    if (sameFileIdentityForCleanup(parents[0]!.identity, parents[1]!.identity)) {
      const name = path.basename(originalPath);
      const alternate = path.basename(alternatePath);
      original = inspectFileIdentitySync(() => fs.lstatSync(originalPath, { bigint: true }));
      try {
        other = inspectFileIdentitySync(() => fs.lstatSync(alternatePath, { bigint: true }));
      } catch (error) {
        if ((names?.has(name) && names.has(alternate)) || !isNotFoundPathError(error)) return undefined;
      }
      if (other !== undefined && sameFileIdentityForCleanup(original, other)) {
        // Matching inodes can belong to newly linked case-distinct names.
        const initialNames = names ?? new Set(fs.readdirSync(parents[0]!.real));
        const bothListed = initialNames.has(name) && initialNames.has(alternate);
        const currentNames = new Set(fs.readdirSync(parents[0]!.real));
        const bothCurrent = currentNames.has(name) && currentNames.has(alternate);
        if ((bothListed && !bothCurrent) || (!currentNames.has(name) && !currentNames.has(alternate))) return undefined;
        observed = name === alternate || !bothCurrent;
      }
    }
  } catch {
    return undefined;
  }
  if (original) {
    inspectFileIdentitySync(() => fs.lstatSync(originalPath, { bigint: true }), original);
    if (other) inspectFileIdentitySync(() => fs.lstatSync(alternatePath, { bigint: true }), other);
    else {
      try {
        fs.lstatSync(alternatePath);
        return undefined;
      } catch (error) {
        if (!isNotFoundPathError(error)) throw error;
      }
    }
  }
  for (const parent of parents) {
    inspectDirectoryIdentitySync(parent.real, parent.identity);
    inspectDirectoryIdentitySync(realpathSync.native(parent.pathname), parent.identity);
    inspectDirectoryIdentitySync(parent.real, parent.identity);
  }
  return observed;
}

export function observePathNamePairSync(
  originalPath: string,
  alternatePath: string,
  names?: ReadonlySet<string>,
): boolean | undefined {
  try {
    return observePathNamePair(originalPath, alternatePath, names);
  } catch {
    return undefined;
  }
}

function probeEntry(directory: string, name: string, names: ReadonlySet<string>): boolean | undefined {
  const alternate = swapAsciiCase(name);
  return alternate === name ? undefined : observePathNamePair(
    path.join(directory, name), path.join(directory, alternate), names,
  );
}

function probeTemporaryEntry(directory: string): boolean | undefined {
  const name = `.fs-safe-case-probe-${randomUUID()}`;
  const io = AtomicIo.sync(fs);
  const owner = new AtomicTempOwner(path.join(directory, name), io);
  try {
    owner.start();
    owner.adopt(runSync(writeTempFile(io, {
      tempPath: owner.pathname,
      content: "",
      mode: 0o600,
      sync: false,
      onIdentity: owner.onIdentity,
    })));
    runSync(owner.assertCurrent());
    const observed = probeEntry(directory, name, new Set(fs.readdirSync(directory)));
    runSync(owner.assertCurrent());
    return observed;
  } finally {
    // Failed cleanup invalidates the observation; the existing owner retains its exit retry.
    runSync(owner.finish({ throwOnCleanupError: true }));
  }
}

function probeDirectory(
  directory: string,
  allowTemporaryProbe: boolean,
  preferredName?: string,
): boolean | undefined {
  const canonical = realpathSync.native(directory);
  const identity = inspectDirectoryIdentitySync(canonical);
  const names = new Set(fs.readdirSync(canonical));
  let observed = preferredName === undefined ? undefined : probeEntry(canonical, preferredName, names);
  for (const name of names) {
    if (observed !== undefined) break;
    observed = probeEntry(canonical, name, names);
  }
  if (observed === undefined && allowTemporaryProbe) observed = probeTemporaryEntry(canonical);
  assertDirectoryIdentitySync(canonical, identity);
  return realpathSync.native(directory) === canonical ? observed : undefined;
}

/** Observe local ASCII case behavior; unknown observations never imply an operating-system default. */
export function probePathCaseInsensitiveSync(
  targetPath: string,
  options: ProbePathCaseOptions = {},
): boolean | undefined {
  const resolved = path.resolve(targetPath);
  const allowTemporaryProbe = options.allowTemporaryProbe !== false;
  let targetExists = true;
  try {
    fs.lstatSync(resolved);
  } catch (error) {
    if (!isNotFoundPathError(error)) return undefined;
    targetExists = false;
  }
  if (targetExists) {
    try {
      return probeDirectory(path.dirname(resolved), allowTemporaryProbe, path.basename(resolved));
    } catch {
      return undefined;
    }
  }

  let directory = path.dirname(resolved);
  for (;;) {
    let exists = false;
    try {
      exists = fs.statSync(directory).isDirectory();
    } catch {
      // A missing or unreadable component can still have a readable existing ancestor.
    }
    if (exists) {
      try {
        return probeDirectory(directory, allowTemporaryProbe);
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
