import fsSync, { type BigIntStats } from "node:fs";
import { FsSafeError } from "./errors.js";
import { sha256FileSync } from "./file-hash.js";
import { resolveReadOpenFlags } from "./read-open-flags.js";
import { errorCauseOptions } from "./root-errors.js";

function pathMismatch(message: string): FsSafeError {
  return new FsSafeError("path-mismatch", message);
}

type Fence = (
  inspect: () => BigIntStats,
  expected: BigIntStats | undefined,
  links: bigint,
  label: string,
) => BigIntStats;

/**
 * Result of a fenced exclusive copy. `not-published` is the definite outcome:
 * the destination name is known to be absent again. `indeterminate` means the
 * cleanup of a partial copy could not be confirmed.
 */
export type ExclusiveCopyOutcome =
  | { status: "published"; destinationIdentity: BigIntStats }
  | { status: "not-published"; error: FsSafeError }
  | { status: "indeterminate"; error: unknown };

export type ExclusiveCopyParams = {
  sourcePath: string;
  targetPath: string;
  /** Identity the staging source must still hold when the copy starts. */
  sourceIdentity: BigIntStats;
  /** Link-identity fence, injected so this module stays leaf-level. */
  fence: Fence;
};

// Fenced publication for filesystems that deny link(2) outright (Android's app
// sandbox, several FUSE and network mounts). The destination is created
// exclusively - an occupied name is never replaced - bytes are copied from the
// identity-pinned staging source, content is hash-verified against the created
// destination descriptor, and the destination inode (not a re-resolved path)
// becomes the publication pin.
export function publishByExclusiveCopy(params: ExclusiveCopyParams): ExclusiveCopyOutcome {
  const { sourcePath, targetPath, sourceIdentity, fence } = params;
  let source: number | undefined;
  let destination: number | undefined;
  let created = false;
  let published = false;
  try {
    source = fsSync.openSync(sourcePath, fsSync.constants.O_RDONLY | resolveReadOpenFlags());
    const sourceStat = fence(
      () => fsSync.fstatSync(source!, { bigint: true }),
      sourceIdentity,
      1n,
      "isolated producer copy source",
    );
    // Read-write so the content fence below can hash the created destination
    // through this same descriptor; O_EXCL keeps the create exclusive, so no
    // other inode can ever have held the name.
    destination = fsSync.openSync(
      targetPath,
      fsSync.constants.O_RDWR | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL,
      0o600,
    );
    created = true;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0n;
    for (;;) {
      const read = fsSync.readSync(source, buffer, 0, buffer.length, Number(position));
      if (read === 0) break;
      let written = 0;
      while (written < read) {
        written += fsSync.writeSync(destination, buffer, written, read - written);
      }
      position += BigInt(read);
    }
    fsSync.fchmodSync(destination, Number(sourceStat.mode & 0o777n));
    fsSync.fsyncSync(destination);
    if (sha256FileSync(source).digest !== sha256FileSync(destination).digest) {
      throw pathMismatch("isolated producer copy failed content fencing");
    }
    const destinationIdentity = fence(
      () => fsSync.fstatSync(destination!, { bigint: true }),
      undefined,
      1n,
      "isolated producer copy destination",
    );
    published = true;
    return { status: "published", destinationIdentity };
  } catch (error) {
    if (destination !== undefined && created) {
      // Never leave a partial copy at the destination name.
      try {
        fsSync.closeSync(destination);
        destination = undefined;
      } catch {
        /* settlement below reports indeterminate */
      }
      try {
        fsSync.unlinkSync(targetPath);
      } catch {
        return { status: "indeterminate", error };
      }
    }
    if (error instanceof FsSafeError && error.code === "path-mismatch") {
      return { status: "not-published", error };
    }
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      return {
        status: "not-published",
        error: new FsSafeError("already-exists", "isolated producer sibling already exists", errorCauseOptions(error)),
      };
    }
    return { status: "not-published", error: error as FsSafeError };
  } finally {
    if (source !== undefined) {
      try {
        fsSync.closeSync(source);
      } catch {
        /* read pin released */
      }
    }
    // The success path keeps the destination descriptor open for the caller's
    // hash read-back; only close it when publication did not complete.
    if (destination !== undefined && !published) {
      try {
        fsSync.closeSync(destination);
      } catch {
        /* settlement already reports indeterminate */
      }
    }
  }
}
