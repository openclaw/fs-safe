# Directory copying and cloning

`@openclaw/fs-safe/copy` materializes independent, caller-owned directory trees. `copyTree` prefers native copy-on-write operations by default, can require cloning, or can copy regular file bytes without cloning or copy offload.

```ts
import { copyTree, createCloneSource, probeTreeClone } from "@openclaw/fs-safe/copy";

const parent = "/srv/worktrees";
const backend = probeTreeClone(parent);
if (backend) {
  const template = `${parent}/template`;
  await createCloneSource(template);
  // Populate this caller-owned template, then keep its contents unchanged.
  await copyTree(template, `${parent}/checkout`, {
    clone: "always",
    signal: AbortSignal.timeout(60_000),
  });
}
```

## Filesystems

| Backend | Operation                                                  | Source preparation                                                                                                          |
| ------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `apfs`  | Native bulk clone, then directory timestamp repair         | `createCloneSource` creates an empty directory.                                                                             |
| `btrfs` | One native writable subvolume snapshot                     | `createCloneSource` creates a subvolume; an ordinary directory is not a snapshot source. No `btrfs` executable is required. |
| `refs`  | Native directory traversal with parallel file block clones | `createCloneSource` creates an empty directory on ReFS, including Dev Drive volumes.                                        |
| `xfs`   | Native directory traversal with parallel file reflinks     | `createCloneSource` creates an empty directory. The XFS volume must support reflinks.                                       |
| `zfs`   | Native directory traversal with parallel file reflinks     | `createCloneSource` creates an empty directory. Requires Linux OpenZFS file reflinks and the pool block-cloning feature. |

Native cloning requires source and destination filesystems that support cloning between them. Automatic and ordinary copying can cross filesystems. The source repository used to populate a template can live elsewhere. ReFS, XFS, and ZFS share file data rather than the whole directory metadata tree, so creating many small files still has a cost.

ZFS uses strict file reflinks within one dataset, not dataset snapshots. The installed Linux OpenZFS version must implement `FICLONE`, and the pool must enable `feature@block_cloning`. The probe identifies ZFS even when that feature is unavailable; `clone: "always"` then fails and `"auto"` can copy bytes. Native cloning was verified on OpenZFS 2.4.1 with POSIX ACLs. See the [OpenZFS block-cloning contract](https://openzfs.github.io/openzfs-docs/Basic%20Concepts/Data%20Storage/Block%20Cloning.html) for filesystem limits and pool sharing counters.

Btrfs preserves native subvolume snapshot semantics: nested subvolume contents are not included. Prepare source-only templates without nested subvolumes. This API does not recursively snapshot a hierarchy of subvolumes.

### APFS permissions

APFS directory cloning does not guarantee descendant ACL preservation. With the `CLONE_ACL` flag used here, live macOS testing preserved the source root's ACL but dropped an explicit ACL on a source descendant. Destination ACL inheritance was also omitted below the cloned root. `probeTreeClone` checks filesystem support only; neither it nor `copyTree` checks whether these ACL semantics meet the caller's permission policy. A successful clone is not proof of source ACL preservation or normal file-creation inheritance throughout the tree.

Callers that require source ACL preservation or destination ACL inheritance must use a creation path that preserves their permission policy. For example, a private Git template cache can prohibit custom descendant ACLs and decline cloning when the destination parent has inheritable ACL entries, the template root carries ACLs, or ACL inspection fails; it must also account for policy changes during cloning. Checking only the source root cannot establish that an arbitrary tree has no descendant ACLs. This library does not inspect or repair ACLs after a clone.

Apple [strongly discourages general directory cloning](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/man/man2/clonefile.2). The [XNU directory-clone authorizer notes unfinished descendant ACL inheritance](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/vfs/vfs_subr.c#L8879); this is one verified limitation, not Apple's stated complete rationale. The bulk operation remains useful for controlled, immutable templates whose callers accept its metadata semantics.

## API

`TreeCloneBackend` is the `"apfs" | "btrfs" | "refs" | "xfs" | "zfs"` union returned by the probe. `CopyTreeOptions` contains the optional `clone`, `signal`, and `concurrency` arguments. `CopyCloneMode` is the `"auto" | "always" | "never"` strategy shared with [`Root.copyIn`](root.md#writes); tree copies default to `"auto"`, while guarded file copies default to `"never"`.

`probeTreeClone(parentPath)` synchronously inspects an existing directory and returns its supported backend name or `undefined`. It creates no probe artifacts. A filesystem name identifies a candidate backend; for example, an older XFS volume may have reflinks disabled. The actual operation determines availability. An unavailable native binding produces `undefined` in automatic mode; the package's explicit native `require` mode still reports a missing binding as an error.

`createCloneSource(destination, { signal? })` creates an empty cloneable source. Its parent must already exist and the destination must be absent.

`copyTree(source, destination, { clone?, signal?, concurrency? })` copies a directory into an absent destination. Existing destinations are never merged or overwritten. The destination must be outside the source tree.

| `clone` policy     | Behavior                                                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `"auto"` (default) | Prefer native cloning; copy bytes when the binding or filesystem capability is unavailable, or cloning cannot cross the filesystem boundary. |
| `"always"`         | Require native cloning. Unsupported operations fail without a byte-copy fallback.                                                            |
| `"never"`          | Copy regular file bytes using reads and writes. No native cloning or copy-offload calls. Works without a native binding.                     |

On Linux XFS and ZFS, `FICLONE` capability failures (including an ioctl denied by container seccomp or LSM policy with `EPERM`) select byte copying in `"auto"` mode; `"always"` reports `unsupported-platform`. Automatic copying does not recover from ordinary file-access permission errors, I/O errors, cancellation, or rejected source contents such as ReFS named streams. Native reflink workers settle and remove partial output before returning a clone failure. A failed clone must leave the destination absent before fallback can create it; otherwise copying fails rather than merging into a partial tree.

`concurrency` accepts integers from 1 through 32 and bounds active file copies. ReFS, XFS, and ZFS cloning default to 16 workers. Byte copying defaults to four concurrent files on Windows and one elsewhere. Btrfs uses its bulk operation. APFS uses a bulk clone followed by native directory-entry enumeration to restore directory timestamps; known regular files and symbolic links need no additional stat or open.

On Windows, automatic byte copying uses the native binding when available to transfer data between the already-checked file handles in chunks of at most 1 MiB, with smaller buffers for small files. This accelerates NTFS and cross-volume copies without reopening source or destination pathnames. The native worker finishes before its descriptors are closed or cancellation is reported. `clone: "never"` and native-disabled copies use JavaScript read/write loops with reusable buffers: at most 1 MiB per active file on Windows, or 128 KiB elsewhere. Both paths share the file-worker budget across sibling directories, wait for all admitted writes after cancellation or failure, and restore directory timestamps after their descendants finish. Completed directory traversals awaiting writes or metadata are bounded by concurrency; ancestors remain pinned while traversing their children.

On Linux, automatic byte copying also uses the native binding when available. It reads in chunks up to 1 MiB, using smaller buffers for smaller source-size hints, and leaves leading and trailing zero-filled portions of each chunk unwritten in the new file, avoiding their allocation on filesystems that support sparse files. A final size update preserves trailing holes and all-zero files. This path uses reads and writes, without cloning or copy offload; it still reads the full logical contents and does not promise identical sparse extent layout. `clone: "never"` retains the JavaScript byte-copy path.

Tree-copy cleanup attempts every acquired close once, even when another close fails. Portable file handles close output before input; completed directories close their pinned source before target; the public wrapper then closes its source before the destination parent. A copy, identity, metadata, native-clone, or cancellation failure already observed at one of those scopes remains the reported value instead of being replaced by cleanup. If that scope otherwise succeeded, its first close failure is reported unchanged. Concurrent siblings have no global structural close order: the first observed sibling failure stops new work while admitted work settles. Portable copying records caller cancellation when it occurs, so a later abort during cleanup cannot replace an earlier copy failure.

For guarded per-file copying, [`Root.copyIn`](writing.md#copy-metadata-and-source-links) can preserve timestamps and Windows non-permission attributes with `preserveMetadata`, and copy literal links with `sourceSymlinks: "copy-link"`. Permission selection remains separate. Windows reparse payload handling is shared with this tree copier.

Clones preserve file contents, empty directories, timestamps, executable modes where supported, and literal symbolic links. Editing a clone does not modify its source. Unsupported filesystem operations fail; callers may choose their own copy or checkout fallback after the failed operation has settled.

Native Windows byte copies can store large zero-filled chunks as sparse ranges when the destination is initially empty and its filesystem supports sparse files. This still reads every source byte and creates an independent copy.

The ReFS backend rejects files with alternate data streams and unsupported reparse-point types instead of silently losing their contents. Symbolic links and junctions are preserved.

For successful native ReFS clones through `copyTree` or `Root.copyIn`, all full
clusters are block-cloned; a final partial cluster may be copied. Both preserve exact bytes and logical file size.
The shared implementation keeps EOF at the source size and rounds only the final
clone request to the allocation-cluster boundary. Microsoft's
[block-cloning rules](https://learn.microsoft.com/en-us/windows/win32/fileio/block-cloning#restrictions-and-remarks)
require cluster-aligned ranges and setting destination EOF before cloning;
rounding a request does not promise physical sharing of a partial final cluster.
Windows x64 and ARM64 tests compare every full-cluster LCN for both APIs,
including the 4 MiB shared prefix of a 4 MiB + 1 byte file.

Failed ReFS clones attempt to remove their partial output through the retained directory handles. On Windows versions that reject the ignore-readonly deletion flag, clone rollback retries without that flag so ordinary output can be removed. It never clears readonly attributes: readonly output can remain, and the original clone error includes the cleanup failure. Other processes retaining output handles can delay deletion beyond settlement; a failed call does not guarantee an absent destination.

XFS and ZFS preserve regular-file and directory modes, timestamps, extended attributes, and ACLs. They reject special files, symlink extended attributes, non-UTF-8 names, and directory nesting deeper than 128 levels. Hardlinked source files become independent reflinked files. Portable byte copying preserves file contents, empty directories, modes where supported, file and directory timestamps, and literal symbolic links; it does not promise ownership, ACL, extended-attribute, alternate-stream, or sparse-layout preservation. On Windows, byte copying rejects unresolved symbolic links because Node does not expose their file/directory link type; resolved links keep their literal target and source type. POSIX dangling links are preserved. Choose a copying policy that meets the caller's metadata requirements; automatic copying can select either path.

`readCloneFileMetadata(files)` asynchronously reads APFS data-stream identities and file metadata in one native batch. Results correspond to input order; missing or unsupported entries return `undefined`. The returned `CloneFileMetadata` includes clone ID, device/inode, size, mode, ownership, and timestamps. These are point-in-time observations, not authorization or proof that later reads remain unchanged. Consumers such as Git index adapters must validate their own content and timestamp invariants. The reader does not follow leaf symbolic links.

All input paths must be absolute and valid before native availability is checked. On platforms other than macOS, `auto` and `off` can return one `undefined` per path without the addon, matching native's unsupported result. On macOS, `off` or an unavailable addon still rejects with `helper-unavailable`; JavaScript cannot supply APFS clone IDs. Explicit `require` mode rejects an unavailable addon on every platform, including for an empty batch. Errors from a loaded native helper remain terminal.

## Borrowed FileHandle transfers

`copyFileHandle` from `@openclaw/fs-safe/advanced` copies bytes between two
already-open regular files. Use it when a snapshot or materialization owner
has admitted the source and opened its own destination:

```ts
import { createHash } from "node:crypto";
import { copyFileHandle } from "@openclaw/fs-safe/advanced";

const digest = createHash("sha256");
const bytes = await copyFileHandle(sourceHandle, targetHandle, {
  maxBytes: expectedSize,
  signal: AbortSignal.timeout(30_000),
  onChunk: (chunk) => { digest.update(chunk); },
  assertBeforeMutation: assertSnapshotOwnerCurrent,
});
```

`CopyFileHandleOptions` contains optional `maxBytes`, `signal`, `onChunk`, and
`assertBeforeMutation`. The result is the actual byte count copied through EOF.
The four options are selected once before descriptor inspection; later mutation
of the options object cannot replace the active budget, signal, observer, or
mutation-authority callback.
The byte limit is not a prefix length: excess data rejects with `too-large`,
including data added after admission. Omitted limits are unlimited; Root's
default read cap does not apply. Zero accepts only an empty source. Invalid
limits reject before descriptor inspection.

The source and target must be distinct regular files; exact device/inode
aliases, including two handles to hardlinked names, reject before writing.
Both reads and writes start at position zero and preserve the handles' current
cursors. Existing destination bytes beyond the copied prefix remain intact.
The target must have been opened **without append mode**: some platforms ignore
positional writes on append handles, and Node exposes no portable open-flags
query. Keep both handles open and free of concurrent I/O through settlement.

The synchronous `onChunk` observer sees each source chunk before any target
write for that chunk. It receives a borrowed view reused by later reads; consume
it immediately without retaining or mutating it. This supports source hashing;
it does not verify bytes persisted by the destination. Callers that require a
destination digest must still hash the destination handle afterward. Observer
and authority callbacks may throw; thenable returns reject with `TypeError`
before the affected write. `assertBeforeMutation` runs immediately before every
partial-write submission and must inspect current authority each time.

The helper reuses Root copying's bounded read buffer and completes positive
short reads and writes. JavaScript file transfers use at most 512 KiB of scratch
space, reduced for smaller source-size hints and capped by a finite byte budget
plus its one-byte overflow probe. A zero-progress write rejects with `helper-failed`.
Cancellation is checked before I/O, after source reads, and before each write;
admitted reads and writes settle before rejection. A rejected operation can
leave a copied prefix. There is no rollback or pathname cleanup.

This helper never opens or closes a file, truncates, chmods, syncs, renames, or
publishes it. Source admission, immutability checks, destination preparation,
durability, publication, and failure recovery stay with the caller. Initial
descriptor inspection does not prove that the source remained unchanged while
copying. Keep existing source-fingerprint and publication checks around the
transfer when building snapshot operations.

### Synchronous descriptor transfers

`copyFileDescriptorSync(sourceFd, targetFd, options?)` provides the same
zero-origin byte transfer for borrowed numeric descriptors. It accepts
`CopyFileDescriptorSyncOptions` (`CopyFileHandleOptions` plus
[`zeroRanges`](durability.md#zero-ranges), source ranges written as zeros
without being read) and returns the copied byte count synchronously:

```ts
import { copyFileDescriptorSync } from "@openclaw/fs-safe/advanced";

const bytes = copyFileDescriptorSync(sourceFd, targetFd, {
  maxBytes: expectedSize,
  assertBeforeMutation: assertSnapshotOwnerCurrent,
});
```

The same regular-file and exact-identity admission, byte limits, short-I/O
handling, cursor preservation, and caller-owned cleanup apply. The target must
be opened without append mode, and both descriptors must remain open and free
of concurrent I/O, including inside callbacks. Neither helper makes a mutable
source into a consistent snapshot or truncates an existing destination suffix.

The synchronous helper snapshots its options once and invokes both
callbacks with no receiver (`this` is `undefined` in strict callbacks).
`onChunk` receives a borrowed view that must be consumed immediately without
retaining or mutating it. Both callbacks must finish synchronously; thenables
throw `TypeError` before the current write. Cancellation is cooperative: a
pre-aborted signal or an abort triggered by a callback stops the transfer before
the next write. Timers cannot interrupt synchronous filesystem calls while the
event loop is blocked. Authority runs before every partial write; an abort
triggered by that assertion prevents the same write.

## Ownership and cancellation

These are low-level operations on caller-owned absolute paths, not Root-relative methods. The source and destination parent must be real directories. The library pins their descriptors and verifies their identities; it does not establish the caller's authorization to use them. Keep the source immutable for the operation, including writes through other aliases, and keep the destination namespace under the caller's control. Literal symlinks in the cloned contents are preserved rather than followed or sanitized.

An already aborted signal prevents dispatch. In-flight cancellation stops cancellable traversal and waits for admitted native writes to finish before rejecting. APFS and Btrfs bulk operations cannot be interrupted once dispatched. An aborted or failed call can therefore leave a destination, including a complete bulk clone. It remains caller-owned; after settlement, the caller decides whether to retain or remove it. Do not start cleanup by racing the cloning promise against an abort promise.

Tree copying preserves caller abort handlers and receives cancellation even when a caller handler stops event propagation, including native cloning and byte-copy fallbacks.

Completion is not a crash-durability guarantee. The API is suitable for reconstructible templates and checkouts; it does not sync every file or replace application-level publication and recovery rules.

A close-only rejection reports descriptor settlement, not whether bytes reached stable storage. The destination can already be complete when a close fails, just as other failed or cancelled calls can leave caller-owned output. Inspect or remove that output only after the copying promise settles and under the same source and destination authority assumptions.

Byte copying retains fractional file and directory access/modification timestamps to the precision supported by Node's timestamp APIs and the destination filesystem. This includes dates before 1970 on Unix. On Windows, [Node's unsigned stat seconds](https://github.com/nodejs/node/blob/v26.8.2/src/node_file-inl.h#L93-L104) can report pre-1970 timestamps as dates about 136 years later; byte copying inherits that upstream limitation.

## Platform tests and benchmarks

After building the host native binding, run `pnpm test test/clone.test.ts test/copy-tree.test.ts`. APFS tests can use the normal macOS temporary directory. For Btrfs, ReFS, XFS, or ZFS, set `FS_SAFE_CLONE_TEST_ROOT` to an existing writable directory on that filesystem. The test creates and cleans only its own temporary children. An explicitly configured unsupported directory fails the test rather than silently skipping platform proof. XFS and ZFS metadata tests require the `attr` and `acl` utilities.

The `ReFS copyIn` CI workflow creates a disposable 2 GiB expanding VHD on
Windows Server 2025 x64 and Windows 11 ARM64. It formats the latter as a Dev
Drive, verifies that the mounted filesystem is ReFS, and sets
`FS_SAFE_CLONE_TEST_ROOT`. `test/root-copy-refs.test.ts` runs the built package on
the main thread and in a real Node Worker, checks shared physical extents with
`readWindowsFileExtents`, independent writes, exclusive publication, byte limits,
cancellation cleanup, and revocation between file copies. Both jobs also run the
tree clone suite, then detach and delete the VHD even after failure. A failed
volume setup fails the job; it never substitutes NTFS or skips the ReFS proof.

Run `node scripts/clone-xfs-proof.mjs MOUNT` on a real XFS volume to verify the public API, hashes, independent writes, and shared physical extents. It requires `filefrag` from `e2fsprogs`. Add `no-reflink` for an XFS fixture formatted with reflinks disabled; strict copying must fail and automatic copying must succeed through byte copying.

Run `node scripts/clone-zfs-proof.mjs MOUNT POOL` on a dedicated, otherwise idle Linux ZFS pool with compression and deduplication disabled. It verifies both `copyTree` and `Root.copyIn` through hashes and changes in the documented `bclonesaved` pool counter. It requires `zfs`, `zpool`, and `findmnt`, including permission to run `zpool sync`. Add `no-reflink` for a pool without block cloning to verify strict refusal and automatic byte fallback. The script creates and removes only its temporary directory; it does not create pools or change their properties.

Run `node benchmarks/clone.mjs SOURCE DESTINATION_PARENT` after `pnpm build` to compare one, four, and 16 workers on the same immutable source. Add `3 auto` or `3 never` to measure three samples of ordinary copying, including NTFS destinations. It records copying time separately from fixture preparation and full file-hash verification, and retains its uniquely named output directory for inspection. Prepare Btrfs sources with `createCloneSource` first.

## Synchronous guarded file copies

`copyRootFileSync` from `@openclaw/fs-safe/advanced` is for synchronous module
hooks and capture owners. Both roots and file paths are absolute; destination
parents must exist. The destination must be absent, and is created exclusively.

```ts
import { copyRootFileSync } from "@openclaw/fs-safe/advanced";

using copied = copyRootFileSync({
  source: { rootPath: "/srv/plugins", absolutePath: "/srv/plugins/plugin.js" },
  destination: { rootPath: "/srv/capture", absolutePath: "/srv/capture/plugin.js" },
  clone: "auto",
  maxBytes: 16 * 1024 * 1024,
  mode: 0o600,
});
// Hash or read copied.fd: this is the owned destination, never a reopened path.
console.log(copied.bytes, copied.method, copied.identity, copied.sourceIdentity);
```

`CopyRootFileSyncOptions` selects the source and destination, `clone`, `maxBytes`,
`mode`, `preserveSourceMode`, `sourceHardlinks`, optional `expectedSourceIdentity`, and
[`zeroRanges`](durability.md#zero-ranges). Zero ranges are written as zeros without
reading them, so they always use the byte copy (`method: "copy"`); `clone: "always"`
is unsupported with them. Callers choose the ranges; the resulting file contains
substituted zeros rather than the source bytes in those regions.
`CopiedRootFileSync` owns a
readable/writable `fd`, with idempotent `close()` and `Symbol.dispose`, and returns
`path`, `bytes`, `method` (`"clone"`, `"copy-file-range"`, or `"copy"`), and exact
bigint destination `identity` and `sourceIdentity` (`dev`, `ino`). Both identities
are readonly and frozen. Closing releases the descriptor, not the file.

Use `fs.stat(path, { bigint: true })` for exact Windows file IDs.
`expectedSourceIdentity` requires bigint components and rejects Number inputs
with `FsSafeError("path-mismatch")`, including unsafe rounded Numbers.

Callers that already pinned a source can pass `expectedSourceIdentity: { dev, ino }`
from `fs.fstatSync(pinnedSourceFd, { bigint: true })`. fs-safe still admits and
opens its own source descriptor, and compares its exact bigint identity before
creating any destination. A mismatch throws `FsSafeError("path-mismatch")`.
Keep the caller's descriptor open across the call; it remains caller-owned and
its cursor is unchanged. Do not derive the expectation from numeric stat fields,
which may have lost identity bits. Omitting the option preserves ordinary source
admission. Every successful copy method returns `sourceIdentity` for the source
actually copied, verified current again at the end of the operation. This binds
identity only; keep any existing source fingerprint/content and destination
receipt checks for concurrent edits and later replacements.

Clone policy matches `Root.copyIn`: the default is `"never"`; `"auto"` tries
native cloning, then bounded copy offload and byte copying on capability failure;
`"always"` requires cloning or throws `unsupported-platform`. APFS cloning
creates the guarded destination name from the admitted source descriptor. Linux
uses FICLONE and copy_file_range. Windows and native-disabled operation copy
bytes; they cannot satisfy `"always"`.

On Btrfs, explicit `"auto"` and `"always"` file copies match the source's NOCOW
flag on the newly created empty destination before cloning. This can override
NOCOW inherited from the destination directory, in either direction. Other
destination flags, including compression policy, are preserved; incompatible
policy can still prevent cloning. A successful NOCOW clone has no data checksums
or compression, and shared extents use copy-on-write until they become unshared.
The source and destination remain independent files. If `"auto"` falls back,
the clone target is removed and a fresh copy inherits the destination directory's
ordinary policy. The default `"never"` mode does not change NOCOW flags.

The source descriptor remains open through before/after source identity checks.
Symlink components are rejected; source hardlinks are rejected unless
`sourceHardlinks: "allow"` is selected. The byte limit is an EOF bound, not a
prefix length: overflow throws `too-large`. Omitted limits are unlimited. An
explicit mode wins over `preserveSourceMode`; otherwise new files use `0o600`
subject to the process umask, consistently with `copyIn`.

Failures attempt identity-checked removal of the owned destination and preserve
replacement entries. This helper creates directly at the destination name, so
other processes may observe partial bytes until it returns. It does not promise
crash durability or a coherent snapshot of concurrent in-place source edits.
Use a private capture directory and keep sources unchanged while capturing.

### Batches of synchronous guarded copies

`createRootFileCopyBatchSync()` on `advanced` returns a disposable
`RootFileCopyBatchSync`. Its `copyFile(options)` takes the same
`CopyRootFileSyncOptions` and returns the same owned `CopiedRootFileSync` as
`copyRootFileSync`:

```ts
import { createRootFileCopyBatchSync } from "@openclaw/fs-safe/advanced";

using batch = createRootFileCopyBatchSync();
for (const name of ["plugin.js", "package.json"]) {
  using copied = batch.copyFile({
    source: { rootPath: "/srv/plugins", absolutePath: `/srv/plugins/${name}` },
    destination: { rootPath: "/srv/capture", absolutePath: `/srv/capture/${name}` },
    clone: "auto",
    maxBytes: 16 * 1024 * 1024,
  });
  console.log(copied.bytes, copied.sourceIdentity);
}
```

On canonical POSIX and ordinary Windows drive paths, the batch retains root and ancestor directory
identities across files. Every use still checks those identities without
following directory symlinks; root and parent canonical paths are rechecked.
Source opens, source and destination file identities, hardlink policy, exclusive
creation, bounds, permissions, and cleanup are checked separately for every file.
No source descriptor, file contents, or successful file-admission result is cached.
An ancestor replacement rejects even when the leaf parent has not changed.
Windows namespaces, short-name spellings, trailing-dot/space components, and
noncanonical path spellings keep the full per-file resolver and its alias handling. There is no option to bypass validation.

Keep the batch scoped to one capture or materialization, with unchanged source
and destination directory topology. `close()` and `Symbol.dispose` idempotently
release its retained metadata; later calls reject with `invalid-path`. Returned
file descriptors remain independently caller-owned. Successful earlier files
are not rolled back if a later copy fails. A failed copy keeps the ordinary
identity-checked cleanup contract; the batch is not an atomic tree transaction
or a coherent snapshot of concurrent edits. The single-file helper also reuses
directory admissions for the duration of its one copy.

Both APIs reuse the freshly checked canonical root during initial canonical path
admission. This avoids repeatedly resolving every absolute root component while
retaining lexical traversal and the before/after root and parent identity checks.
Windows namespace spellings and root aliases retain the ordinary resolver, including its handling
of dot segments in symlink targets. No caller changes are needed for the
single-file improvement.

## Exact identity receipts

`copyRootFileSync()` returns exact bigint `identity` (destination) and
`sourceIdentity` values. Pass `sourceIdentity` to `expectedSourceIdentity` to
bind another copy to that source, or the destination `identity` when copying the
new file. `Root.copyIn()` reports exact bigint `dev`/`ino` through
`onDestinationPublished`; retain that callback receipt when reopening the output.
`PublishedWriteIdentity` callbacks already use the same exact shape.

`readCloneFileMetadata()` now also supplies `exactIdentity`, derived from the
same native metadata record as its legacy `dev` and `ino` fields. These remain
point-in-time observations. Exact identity does not grant ownership or protect
against later replacement; use the operation's identity-checking API.
