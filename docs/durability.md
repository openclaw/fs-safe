---
title: Directory durability
description: "Pin directory identities, fsync publication metadata, and durably create nested directory paths."
---

# Directory durability

Sync the directory after changing a name. Sync the file first if its contents
must survive a crash. To create a directory and sync each new edge, use
`ensureDurableDirectory`.

```ts
import { ensureDurableDirectory } from "@openclaw/fs-safe/durability";

const directory = await ensureDurableDirectory({
  directoryPath: "/srv/backups/sqlite",
  mode: 0o700,
});
if (directory.parentSync.status === "unsupported") {
  throw new Error("Directory persistence unavailable");
}
```

| Need | Call | Options and defaults |
| --- | --- | --- |
| Sync an existing directory once | `syncDirectory` or `syncDirectorySync` | Path or receipt. `label` defaults to `"directory"`. |
| Keep the same directory across a mutation | [pinDirectory](#pinned-directories) | Same inputs. Close in `finally`. |
| Create missing directories | `ensureDurableDirectory` | Required `directoryPath`. Default Node mkdir mode subject to umask. Optional `create` and `expectedExistingIdentity`. |
| Publish a completed file under a new name | [publishFileExclusive](#exclusive-file-publication) | Required `sourcePath`, `targetPath` and [strategy](#strategies). `onSyncFailure` defaults to `"rollback"`. |
| Verify contents | [sha256File](#streaming-sha-256) or `sha256FileSync` | Unlimited bytes, no cancellation or substituted ranges by default. |

## Outcomes and failure semantics

In a `DirectorySyncOutcome`, `synced` confirms the directory sync. `parentSync: { status: "not-needed" }`
means there was no new edge to sync. `unsupported` can carry a platform
`code`. Decide whether your application can accept it.

POSIX synchronization failures propagate. Windows directory handles do not
portably support `FlushFileBuffers`; the known unsupported error family is
reported as `unsupported` after the pathname and pinned identity are checked
again. Directory-open access failures and other Windows I/O failures still
propagate.

`syncDirectoryBestEffort()` and `syncDirectoryBestEffortSync()` intentionally
discard both unsupported outcomes and failures. Use them only when the primary
write remains useful without a crash-durability promise.

On Windows, pathname inputs and supplied directory receipts reject NTFS
alternate-stream and directory-index namespace spellings before opening,
creating, hashing, or publishing anything. This applies to directory
durability, `publishFileExclusive()`, and the pathname overloads of
`sha256File()` and `sha256FileSync()`; the already-open `FileHandle` and
borrowed numeric file-descriptor overloads are unchanged. Ordinary colon-bearing
POSIX paths remain valid.

## Pinned directories

`pinDirectory()` rejects final symlinks and non-directories. On POSIX it opens
with `O_DIRECTORY`, `O_NOFOLLOW`, and `O_NONBLOCK`, then compares the open
descriptor, pathname identity, and canonical path. `assertCurrent()` repeats
those checks. This prevents a pathname replacement from turning a later sync
into proof for a different directory.

Pathname and descriptor checks compare exact bigint device and inode values.
Each inspection allows one retry for unknown Windows identity components,
retaining known components and rejecting definite mismatches immediately.
Persistent unknown identity fails closed with `path-mismatch`, including on an
otherwise usable directory. A failed preflight identity check never syncs the
descriptor; a replacement discovered after sync still rejects the operation.

Keep the original directory receipt or its `identity` object. A private exact
snapshot prevents edits to public numeric metadata from changing authority.
Changed identity or path fails. If copying a receipt preserve immutable
`exactIdentity`, including for `expectedExistingIdentity`. Bare copied numbers
must be safe integers and nonzero on Windows.

Caller-supplied receipts may use `DirectoryReceipt<BigIntStats>` with the result
of `lstat(path, { bigint: true })`. `pinDirectory()`, `syncDirectory()`,
`syncDirectorySync()`, `publishFileExclusive()`'s `parentReceipt`, and
`stageFileInDirectory()` accept both numeric and bigint receipt inputs.
`DirectoryReceipt` without a type argument and all returned durability receipts
still expose numeric `Stats`, including working type predicates and Date
properties. Bigint metadata is projected from the supplied observation, retaining
fractional timestamps and the private exact device/inode identity.

The `PinnedDirectory` returned by `pinDirectory` keeps a descriptor across your operation.

```ts
import { pinDirectory } from "@openclaw/fs-safe/durability";

const pinned = await pinDirectory(directory);
try {
  await publishSnapshot();
  const outcome = await pinned.sync();
  if (outcome.status === "unsupported") throw new Error("Directory sync unavailable");
} finally {
  await pinned.close();
}
```

Call `close()` in `finally`. Closing is idempotent; using a closed pin fails.

These checks intentionally reject a moved or replaced pathname. For one file's
abort cleanup through its original directory after a move, use the separate
[retained-directory staging lifecycle](staged-file.md). Its cleanup authority
does not weaken `pinDirectory().assertCurrent()` or `.sync()`, and namespace
cleanup is not proof of crash durability.

## Durable directory creation

`ensureDurableDirectory()` finds and pins the nearest existing ancestor,
creates the requested path, opens every new directory segment, and synchronizes
each new parent-to-child edge from the leaf upward. It returns the final
directory receipt plus the aggregate parent-sync outcome.

`ensureDurableDirectory()`, `syncDirectory()`, and `syncDirectorySync()` finish
closing their directory descriptors before returning. An earlier operation
failure takes precedence over a close failure. If the operation succeeded,
the first close failure is reported.

By default it uses fs-safe's guarded one-segment-at-a-time absolute-directory
creator. Advanced callers can pass `create` when directory creation needs
platform-specific ACLs or another product-owned policy. The callback owns the
safety of its mutations and must create exactly `directoryPath`; fs-safe
validates and pins every resulting segment before any synchronization is
accepted.

`expectedExistingIdentity` binds an existing target to an identity observed by
the caller before a separate permission or policy check. A missing or replaced
target fails with `FsSafeError("path-mismatch")`.
Use bigint `dev` and `ino` from `lstat(path, { bigint: true })` or
[`readDirectoryIdentity()`](directory-identity.md) for caller-owned observations
that may exceed the numeric safe-integer range. An original library receipt's
`identity` object also retains its private exact identity for this option.

## Exclusive file publication

`publishFileExclusive` pins a regular source without following the leaf or
blocking on FIFOs. It verifies optional `expectedSourceIdentity` and requires
any `parentReceipt` to match the resolved target's direct parent. Sync staged
contents first. A link shares the inode, so keep the source immutable.

Pass `expectedSourceIdentity` from `fs.stat(path, { bigint: true })` (or
`fs.lstat`) for exact Windows file IDs. Unsafe Number components cannot prove
identity and reject with `FsSafeError("path-mismatch")` before publication;
safe integer Numbers remain supported. Internal source fences use bigint stats.

Every successful publication returns `exactIdentity: Readonly<{ dev: bigint;
ino: bigint }>` alongside the unchanged `identity: Stats` metadata view. Both
come from one final bigint `fstat` of the retained descriptor. Pass
`result.exactIdentity` back as `expectedSourceIdentity` when publishing that file
again. Passing the whole publication result is also supported: its explicit
`exactIdentity` takes precedence. `sameFileIdentity()` and
`copyRootFileSync().expectedSourceIdentity` accept that same receipt shape.

On Windows, the Number view may round an NTFS file ID; it must not be used for
identity checks. Do not re-stat a pathname to reconstruct an earlier publication
receipt: that can observe a replacement. After a failed publication,
`PublishFileExclusiveFailureDetails.exactTargetIdentity` identifies the created
target when known; `targetIdentity` remains the legacy numeric view. Retain the
exact failure field when inspecting a preserved target. Unknown or mismatching
identities still fail closed.

Trusted relative source and target paths are resolved to absolute paths before
authority checks. On Windows, ordinary drive-relative operands are anchored at
entry before namespace-alias admission. A caller-supplied `parentReceipt` must
still name the resolved target parent and is not relaxed by this compatibility
rule.

### Strategies

Choose the strategy explicitly.

| Strategy | Behavior | Native requirement |
|---|---|---|
| `link-required` | Create a same-filesystem hardlink or propagate the failure. | No; guarded JS `link` fallback remains. |
| `link-or-copy` | Try hardlink, then clone, Linux `copy_file_range`, then the JS byte loop for classified unsupported errors. | No; acceleration is optional. |
| `rename-noreplace` | Move the source without replacing an existing target; Linux `auto` can use identity-checked link/unlink when no-replace rename is unsupported. Success consumes `sourcePath`. | Yes. |

`rename-noreplace` normally uses atomic native rename. On Linux in native `auto`
mode, a definitively unsupported `RENAME_NOREPLACE` result (`EINVAL`, `ENOSYS`,
or unsupported-operation errno) permits the descriptor-relative file-publication fallback.
It requires a regular source with one link, retains both parents, creates the
target with `linkat` without following symlinks, verifies both names against the
staged identity with exactly two links, pins the destination, and closes the
source descriptor before identity-bound unlink. It then verifies the target has
one link. Fallback collisions report `already-exists` without clobbering;
the atomic rename path retains its existing `EEXIST` error.
Success still returns `method: "rename-noreplace"`, with the additive
`fallback: "link-unlink"` field identifying this weaker mechanism. Atomic rename
and the other strategies omit `fallback`.

The handoff precedes unlink so NFS need not create or finish deleting a hidden
name for an open source. Success still requires the exact destination identity,
one remaining link, and source absence. Missing native link or identity-bound
unlink support fails closed. Unverified or substituted destinations are preserved.

**Link/unlink is not crash-atomic.** A crash between those syscalls can leave both
names on the same complete inode. Callers must recognize that interrupted pair
as incomplete evidence or recover it under their own identity/ownership rules
before accepting a sealed artifact. After rename or fallback unlink, publication awaits the source directory
flush on its open handle, then synchronizes the target through the pinned
directory or `parentReceipt` before returning. These directory barriers do not
flush file contents: callers must finish and synchronize staged contents first.
Identity checks and syscalls remain separate, not source-name compare-and-swap;
detected substitutions refuse completion and preserve evidence.

Native `require` remains fail-closed with `helper-unavailable` and
`details.capability === "rename-noreplace"`. Missing helpers, native `off`, and
non-Linux platforms gain no fallback. If `linkat` returns `EPERM`, `EOPNOTSUPP`,
`EMLINK`, `EXDEV`, or `ENOSYS`, publication also fails closed, naming both
`rename-noreplace` and `details.fallbackCapability: "linkat"`. Permission or link
count limits need not mean the entire filesystem lacks hard-link support.
`link-required` and `link-or-copy` do not use `renameat2` and are unchanged.

### Copy fallback

`isHardlinkFallbackError` allows `link-or-copy` to try copying only for
`EACCES`, `EPERM`, `EXDEV`, `ENOTSUP`, `EOPNOTSUPP` or `ENOSYS`. Real creation
denials still fail. `EEXIST` never permits fallback. A byte copy creates the final name
before writing. Readers can see empty or partial contents, and a crash can
leave them behind. Use `link-required` or `rename-noreplace` when readers
must see complete staged bytes at first appearance.

The exclusive copy uses the pinned source, sets `0600` by descriptor regardless of umask, syncs the
file and checks source and target identities and SHA-256. Clones can share
physical storage. See [native publication](native.md#publication-and-hashing).

## Publication failure receipts

If `publishFileExclusive()` fails after creating the target, it throws an
`FsSafeError` with a `details` receipt:

```ts
type PublishFileExclusiveFailureDetails = {
  phase:
    | "hardlink-create" | "hardlink-verify"
    | "copy-create" | "copy-verify"
    | "rename-create" | "rename-verify"
    | "directory-sync";
  targetCreated: boolean;
  exactTargetIdentity?: ExactFileIdentity;
  targetIdentity?: { dev: number | bigint; ino: number | bigint };
  cleanup: "removed" | "preserved" | "unknown";
  directorySync?: { status: "failed"; code?: string };
  fallback?: "link-unlink";
  publication?: "published";
  sourceRemoval?: "not-attempted" | "still-linked" | "unverified" | "removed";
};
```

`"removed"` means the path still matched the identity created by this call and
was unlinked (or was already absent). `"preserved"` means it was deliberately
retained—for example after a successful no-replace rename—or the pathname had
been replaced and therefore was not safe to remove. `"unknown"` means cleanup
could not verify or remove the created identity. Callers that run a second
application-level guard, such as SQLite snapshot validation, should branch on
this receipt instead of inferring ownership from path existence. The original
failure remains available as `cause`. Failures before target creation retain
their existing error shape and do not claim a cleanup result.

After a fallback link succeeds, failure always preserves the target, irrespective
of `onSyncFailure`. The receipt reports `fallback: "link-unlink"`,
`publication: "published"`, and the source-removal state. `still-linked` means
unlink failed and both names were reverified as the exact two-link pair;
`not-attempted` means pair verification failed before unlink; `unverified` means
unlink failed and the pair could no longer be verified; `removed` means unlink
completed but a later verification or sync failed. Publication describes the
completed link operation, not continuing authority over the target pathname.
Unverified targets do not receive a claimed `targetIdentity`.

Source and target identities are checked again after successful or unsupported
directory synchronization, while their descriptors remain owned. A late
verification failure retains its strategy's verification phase and is not a
directory-sync failure. Completed copied targets stay pinned during conditional
cleanup; substituted entries remain untouched. Returned numeric metadata comes
from the retained target descriptor and grants no continuing pathname authority.

### Directory-sync failure policy

With `rename-noreplace`, the source directory sync runs first. It tolerates
`EPERM`. Other errors preserve the target and reject in `rename-verify`
without a `directorySync` result.

Only a thrown **target** directory sync failure activates `onSyncFailure`
(`PublishFileExclusiveSyncFailurePolicy`). `unsupported` counts as success.

| Policy | Result on a thrown sync failure |
| --- | --- |
| `"rollback"` | Default. Attempt unlink only for the same created identity. Check `cleanup`. |
| `"preserve"` | Keep the complete file. The receipt includes `targetCreated: true`, identity and `cleanup: "preserved"`. |
| Either with `rename-noreplace` | Preserve after successful rename or fallback link. This can be the only remaining name. |

The error includes `directorySync: { status: "failed", code? }`. Neither the
preserved name nor a rollback deletion has proven persistence. Use the receipt
to decide recovery. A single publication cannot implement a multi-file commit.
For atomic replacement recovery see [copy fallback](atomic.md#eperm-and-copy-fallback).

## Streaming SHA-256

`sha256File()` hashes either a pathname string or an already-open Node
`FileHandle`. A backup verifier can pin the file itself, compare its size, and
keep ownership of the handle:

```ts
import { open } from "node:fs/promises";
import { sha256File } from "@openclaw/fs-safe/durability";

const snapshot = await open(stagedArchive, "r");
try {
  const before = await snapshot.stat();
  const hash = await sha256File(snapshot, { maxBytes: before.size });
  if (hash.bytes !== before.size || hash.digest !== manifest.sha256) {
    throw new Error("staged backup does not match its manifest");
  }
} finally {
  await snapshot.close();
}
```

The result is `{ bytes, digest }`, where `digest` is lowercase hexadecimal.
The optional `Sha256FileOptions` argument supports `maxBytes`, `signal`, and `zeroRanges`.
`maxBytes` accepts a non-negative safe integer (including zero), or
`Infinity` for no limit, which is also the default. Oversized files reject with
`FsSafeError("too-large")`; reads stay bounded to at most `maxBytes + 1` bytes,
even if the file grows after its initial size check. Hashing never silently
truncates to the limit.

Pass `signal` to cancel. A pre-aborted signal rejects before file I/O or native
loading. In-flight cancellation is cooperative between reads and rejects with
the signal's original reason only after the pending read or native task stops.
Callers may close their handle after awaiting rejection; do not close it while
the operation is pending. A signal can be shared by successive or concurrent
hashes. Neither mode provides a snapshot of concurrently modified contents;
callers requiring stable content must also fence identity and metadata.

The handle overload never closes the caller's descriptor and uses positioned
reads, so it does not alter the descriptor's current offset. The path overload
rejects symbolic links and non-regular files, compares lossless bigint identities
from the pre-open pathname inspection to the opened descriptor and from that
descriptor to the current pathname, and closes its own handle. All identity
checks complete before any JavaScript or native hashing. Each inspection allows
one bounded retry for unknown Windows identity components, retaining known
components and rejecting known differences immediately. Persistent unknown
identity fails closed with `path-mismatch`, even for benign files: this trades
availability for verifiable identity. Retries inspect the same descriptor or
pathname without reopening the file and repeat the symlink and file-type checks.
POSIX opens are nonblocking, so a raced FIFO or device is rejected after
descriptor inspection rather than waiting for a writer.

A pathname hash reports failure to close its owned descriptor after successful
hashing. If hashing, admission, or cancellation already failed, that original
failure remains primary even when close also fails. This also applies to
`sha256FileSync()`; borrowed handles and descriptors remain caller-owned.

Without zero ranges the optional native task handles digest work off-thread.
Fallback uses positioned reads up to 256 KiB, checks actual EOF even after a
stale size hint and hashes on the JavaScript thread. Native `require` still
refuses absent support. Windows uses an independent reader for borrowed
handles to preserve position.

### Zero ranges

`zeroRanges?: readonly ZeroRange[]` explicitly substitutes zeros for caller-selected
`{ offset, length }` byte ranges without reading them. The digest and comparisons
cover the substituted zeros, not the on-disk bytes in those ranges. Callers own
the choice of ranges and must use the same ranges for every digest they compare.
This is useful for SQLite's 512 lock bytes at offset 1 GiB: Windows byte-range
locks are mandatory, so reading them while a connection holds an exclusive lock
can fail with `EBUSY`.

Offsets must be non-negative safe integers, lengths must be positive safe
integers, and `offset + length` must be a safe integer. Invalid numeric ranges
throw `RangeError` before file I/O. Ranges are copied, sorted, and merged,
including adjacent and overlapping entries. Zeros stop at the observed EOF;
ranges past EOF do not extend a digest or copy. Substituted extents rely on
checked size metadata, so use this option with regular files whose reported
size describes their contents. With nonempty ranges, observed size changes
fail with `FsSafeError("path-mismatch")` before skipping a range
or reporting success; this does not make concurrent in-place edits a snapshot.
An absent or empty list preserves ordinary byte-for-byte behavior and native
fast paths. A nonempty list uses JavaScript hashing or byte copying.

`ZeroRange` is exported as a type from `/durability`, `/advanced`, and `/file-io`.
`sameFileContentsSync()`, `copyFileDescriptorSync()`, `copyRootFileSync()`, and
`createRootFileCopyBatchSync().copyFile()` accept the same option. Async
`copyFileHandle()`, `copyFile()`, and `Root.copyIn()` do not accept it. No internal
identity, publication, archive, copy, or durability verification opts into
substituted bytes.

### Synchronous hashing

`sha256FileSync()` accepts a pathname or a borrowed numeric file descriptor and
returns the same `{ bytes, digest }` result. It shares `Sha256FileOptions`,
including the default unlimited byte budget and `too-large` errors for growth
beyond `maxBytes`. It always reads from offset zero with bounded positional
`readSync` calls and leaves a borrowed descriptor open at its original position.
Path inputs use the same regular-file, final-symlink, nonblocking-open, and exact
bigint admission checks described above, then close their owned descriptor.
These checks do not provide ancestor confinement or a snapshot of concurrent edits.

The synchronous API uses Node's crypto implementation in every native mode,
including `require`; it never loads a native binding. It blocks the calling
thread until hashing finishes or throws. A pre-aborted signal fails before I/O,
and synchronous signal changes are checked between operations with the original
reason preserved. Timers and other JavaScript callbacks cannot run while the
hash is executing; use `sha256File()` when responsive cancellation is needed.

## Existing Windows file retirement

[`retainFileInDirectory`](retained-file.md) describes identity-bound native
disposition and resource settlement separately from persistence. Its result is
always `persistence: "not-proven"`; neither accepted disposition nor observed
namespace absence is a directory/volume barrier or an application commit.
