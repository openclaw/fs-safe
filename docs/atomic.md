# Atomic writes

Use `replaceFileAtomic` to replace a file at a trusted path. It writes a
complete sibling before rename. For names from untrusted callers use
[Root.write](writing.md).

```ts
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";

await replaceFileAtomic({
  filePath: "/srv/workspace/state.json",
  content: JSON.stringify({ ready: true }),
  dirMode: "preserve",
  syncTempFile: true,
  syncParentDir: true,
});
```

| Goal | Helper | Important difference |
| --- | --- | --- |
| Replace bytes | `replaceFileAtomic` or `replaceFileAtomicSync` | Syncs and non-atomic copy fallback are opt-in. |
| Write UTF-8 | [writeTextAtomic](#writetextatomic) | Syncs and permission-error copy fallback are enabled. |
| Publish a tree | [replaceDirectoryAtomic](#replacedirectoryatomic) | Existing target disappears briefly. |
| Move across devices | [movePathWithCopyFallback](#movepathwithcopyfallback) | Source cleanup can fail after publication. |

## `replaceFileAtomic` / `replaceFileAtomicSync`

| `ReplaceFileAtomicOptions` field | Default | Effect |
| --- | --- | --- |
| `filePath`, `content` | Required | Destination and string or `Uint8Array`. |
| `dirMode` | `0o700` | Can tighten an existing POSIX parent. Use `"preserve"` to leave it alone. |
| `mode`, `preserveExistingMode` | `0o600`, false | Opt into inheriting ordinary rwx bits. |
| `tempPrefix` | `.fs-safe-replace` | Nonempty prefix without separators. The tail stays random. |
| `renameMaxRetries`, `renameRetryBaseDelayMs` | 0, 50 | Retry `EBUSY` with exponential backoff. |
| `syncTempFile`, `syncParentDir` | Both false | Sync the stage before rename or copied file after writing. Request best-effort parent sync after publication. |
| `destinationHardlinks` | Unset | Set `"reject"` to refuse multiple names for a destination file. |
| `renameIdentity` | `"strict"` | Content verification weakens identity checks. See the unstable rename identity section below. |
| `allowDrvfsRenameRecovery` | False | Only for [verified DrvFS](#drvfs-hidden-rename-recovery). |
| `copyFallbackOnPermissionError` | False | Allow [non-atomic copy](#eperm-and-copy-fallback) on `EPERM` or `EEXIST`. |
| `copyFallbackRestore` | `"none"` | `"restore-original"` requires an explicit `maxRestoreBytes`. |
| `throwOnCleanupError` | False | Include owned temp cleanup failures. |
| `beforeRename` | None | [Prepare a backup](#beforerename) after staging. |
| `assertBeforeMutation`, `onDestinationState` | None | [Check authority and record state](#atomic-write-authority-and-destination-state) synchronously. |
| `fileSystem` | Node | [Test adapter](#test-injection). |

### Errors and recovery

Success returns `{ method: "rename" | "copy-fallback" }`. A rejection after
rename can leave a complete replacement. On `path-mismatch` inspect the current
entry and any state receipts. Never weaken identity policy automatically.
A failed fallback can leave partial bytes. A callback error can be any value.

### Publication and modes

The normal path applies modes by descriptor. A restrictive umask or differing
special bits can require correction before publication. With both syncs requested, file
sync precedes rename and parent sync follows it.

With both file and parent synchronization enabled, native macOS uses the
[ordered file write and full directory flush](writing.md) for sibling renames.
If the addon is unavailable, portable writes keep their ordinary sync calls even
in native `require` mode. A `beforeRename` hook keeps the full staging flush and
the parent sync decision follows the hook. Content verification also keeps a
full staging flush because it can adopt another descriptor. Adapters keep their
own sync calls. A full flush failure can
surface after rename, including a retained-file flush if the parent cannot be
synced. Copy fallback still syncs the destination file itself.

POSIX checks the no-follow parent descriptor against exact pre-open identity.
Failed descriptor access stops the operation. Windows only passes mode to mkdir.
No pathname chmod fallback runs. With `dirMode: "preserve"`, the writer
verifies existing parents, including concurrent winners, without changing
their modes. It sets each POSIX directory it creates exclusively to `0700`
regardless of umask. Windows uses `0700` for mkdir without POSIX enforcement.
A numeric mode applies to the immediate POSIX parent, new or existing.

Async replacement serializes by destination within one process. Use a
[sidecar lock](sidecar-lock.md) across processes. Protect parents from
untrusted mutation. Name checks cannot make rename or unlink conditional.

Relative paths retain their literal suffix so `.` and `..` keep Node's existing
filesystem semantics. On Windows, an ordinary drive-relative destination such
as `C:.\\state.json` is captured at entry by anchoring the drive's current
directory without normalizing that suffix. The anchored absolute spelling is
used for staging, locks, callbacks, publication, and cleanup. Any additional
colon remains visible and is rejected as a filesystem namespace alias before
I/O; malformed namespace-drive spellings remain rejected.

`preserveExistingMode` snapshots only the ordinary rwx bits (`0o777`) from an
existing non-symlink regular destination. A final symlink fails with
`FsSafeError("symlink")`; a directory or other non-regular destination fails
with `FsSafeError("not-file")`. Set-user-ID, set-group-ID, and sticky bits are
never inherited. Mode inheritance does not copy ownership, ACLs, extended
attributes, or exact destination identity. Rename publication creates a new
inode; an in-place copy fallback can retain metadata already attached to its
pinned destination. The snapshot does not make replacement a compare-and-swap
operation, so the destination parent must still be protected from untrusted
concurrent namespace mutation.

### `beforeRename`

The async hook receives `{ filePath, tempPath }` after staging. Failure
skips rename. The sync hook must finish synchronously. Promises, thenables
and generator objects give `TypeError` before publication. Rejected promises
are consumed and generators never advance. Other sync returns are ignored.

The writer pins the original stage. It requires the same single-link regular
file after the hook, on each retry, entering fallback and after rename.
Cleanup preserves observed substitutes. A late mismatch cannot undo publication.

Thrown values survive successful cleanup, even falsy ones. Classification reads
the error code once without coercion. An unavailable code preserves the error.
An adapter can commit and throw without a success receipt. If temporary cleanup
also fails, `throwOnCleanupError` keeps the original in `cause`. Otherwise the
temp remains registered for identity-checked exit cleanup. Both paths still
close. A subsequent close failure gives `AggregateError` in operation or
cleanup then close order.

### Atomic write authority and destination state

Use `assertBeforeMutation` when a write depends on a lease or other revocable
application authority. Both atomic variants capture the callback at entry and
run it synchronously before directory creation or mode changes, compatibility
lock acquisition, staging creation and writes, each rename attempt, and fallback
removal, destination acquisition, truncation, and each content write. Asynchronous destination identity checks
finish before the final authority check; no await separates that check from the
write dispatch. A dispatched operation still owns its completion.

`onDestinationState` captures facts that a caller may need if the operation later
rejects:

```ts
type ReplaceFileAtomicDestinationState =
  | Readonly<{ state: "removed"; path: string }>
  | Readonly<{
      state: "writing" | "published";
      path: string;
      dev: bigint;
      ino: bigint;
    }>;
```

- `removed` follows successful removal of an existing fallback destination.
- `writing` records the fallback's retained descriptor after exclusive creation
  or the first successful truncation of an existing `restore-original` target.
  Opening an existing target leaves it untouched and emits no receipt. This state
  does not claim that all requested bytes were written.
- `published` follows successful rename and destination identity verification,
  before parent synchronization or descriptor close can fail. Copy fallback
  reports it after its content, mode, and requested file synchronization complete.
  The explicit `verify-content-with-lock` policy first applies its existing
  locked content verification to admit the replacement descriptor.

Receipts are frozen and use the destination spelling captured by the operation.
File identities come from retained descriptors, never from reopening a pathname
after a failed copy. Failed or indeterminate admission can leave no identity
receipt; a rename followed by replacement before verification also has no
publication receipt. Do not infer ownership from a fresh post-failure stat. A later writer
can replace the pathname, so compare the recorded identity with the current
entry and recheck application authority before compensation. Receipts do not
promise durable storage or authorize rollback.

Both callbacks must complete synchronously; Promise, thenable, and synchronous
or asynchronous generator results are rejected. Returned generators are never
advanced; other ordinary return values are ignored. The first callback refusal
is terminal, including falsy thrown values; an `EPERM`, `EEXIST`, or `EBUSY` code
from a callback never starts fallback or retry. Refusal during an in-place
fallback also stops new restoration writes. Final mode, synchronization, close,
and private-stage cleanup may still settle against owned identities after
revocation. Callback refusal does not delete a published destination or a
competing file at a staging name. An observer that throws must retain its receipt
first if recovery needs it.

Hook side effects belong to the caller.

### FUSE, Windows exFAT/FAT32, and unstable rename identity

Some FUSE and Windows exFAT or FAT32 volumes change identity across rename,
even without concurrency. Shorter stage names cannot ensure stability. Both
file variants support `renameIdentity: "verify-content-with-lock"`. This
accepts a changed identity only after no-follow reopen and matching SHA-256
under an exclusive hashed sidecar lock in the parent. The accepted descriptor
stays pinned through parent sync and final verification.

Stale locks fail closed. Mismatched content rejects without rollback.
A peer ignoring the lock could substitute identical bytes. Use only in a
directory you control. Callback staging remains strict.

### DrvFS hidden-rename recovery

Enable `allowDrvfsRenameRecovery` only for `ENOENT` after successful rename.
Default verification adds no probes. On Linux only negative device evidence
is cached, so device reuse can only keep strict verification. Healthy writes
keep ordinary verification.

Recovery requires retained-parent 9p magic `0x01021997` and an unambiguous
`/proc/self/fdinfo/<fd>` mount ID matching a `9p` mount with `aname=drvfs`
in `/proc/self/mountinfo`. Missing or uncertain evidence fails closed.
No pathname heuristics, test mutations or positive cache can enable it.

Recovery closes the operation's file descriptors, then reopens the published
name through guarded helpers. It requires the pre-rename exact bigint device
and inode, regular-file type, one link, size, mode, owner and group. Parent
identity/confinement checks remain in force. Byte-backed writes compare content
as well; callback staging compares a SHA-256 digest captured before rename.
There are at most five reopen attempts, retrying only `ENOENT` with 20 ms delays.
A swap, deletion or ownership change fails. A mode that prevents the required
read also fails; recovery never widens permissions to read the file. Descriptors
owned by other code can keep the name hidden and exhaust the retry budget.

**Residual risk:** closing the last descriptor gives up continuous inode
retention. If an inode is deleted and its complete identity is recycled before
verification, identity alone cannot distinguish it. NTFS file references include
a 16-bit sequence that wraps after 65,536 reuses of the same record; DrvFS
admission does not prove the underlying Windows filesystem is NTFS. Content
comparison narrows this risk but cannot distinguish an identical replacement.
Scheduling pauses are not bounded by retry counts or delays. Enable this option
only when accepting that tradeoff for the affected mount.

| API | Where to enable | Content check after recovery |
| --- | --- | --- |
| `replaceFileAtomic`, `replaceFileAtomicSync` | options | exact bytes |
| `writeTextAtomic`, `writeJson`, `writeJsonSync` | options | exact serialized bytes |
| `Root.write`, `writeJson`, `create`, `createJson` | Root defaults or per-call options | exact bytes for buffered input |
| `Root.copyIn`, streamed `Root.create` | Root defaults or per-call options | metadata; bytes are not retained |
| `fileStore`, `fileStoreSync` | store defaults or write options | exact bytes for buffered/JSON writes |
| `jsonStore`, `fileStore().json()` | JSON-store options or parent store defaults | exact serialized bytes |
| `writeSiblingTempFile`, sibling `writeExternalFileWithinRoot` | options | pre-rename digest |
| `stageFileInDirectory` | staging options | exact bytes |
| `writeSecretFileAtomic`, `createSecretFileAtomic` | options | exact bytes |

The same admission and metadata requirements apply to native and TypeScript
implementations and synchronous and asynchronous writes. This option is separate
from `renameIdentity: "verify-content-with-lock"`, which addresses changed inode
identities on other filesystems; DrvFS recovery never accepts a changed identity.

### `EPERM` and copy fallback

With fallback enabled and restoration off, the writer removes the existing destination and exclusively
opens a new one with no-follow where supported. It refuses known symlinks.
`destinationHardlinks: "reject"` checks the pinned file's link count before
rename and again in fallback. Both sides require exact bigint observations.
Windows retries unknown components once on the same path or descriptor.
Adapters must honor `{ bigint: true }`.

The asynchronous helper closes a successfully admitted hardlink-check pin
best-effort, including synchronous adapter throws and rejected close promises.
The synchronous helper reports a close failure after successful admission.

Copy-source close is best-effort. A failed pinned-destination admission also
preserves its selected failure when close fails. These cleanup rules include
synchronous throws and rejected promises from custom asynchronous adapters.

The best-effort parent-directory synchronization helper also ignores either form
of close failure. Parent-directory mode admission and its close remain fail-closed.
If parent preparation and its descriptor close both fail, sync and async replacement
report an `AggregateError` retaining the preparation failure first and the close
failure second. A close failure alone is propagated unchanged.
A compatibility-publication handle that was not adopted also receives one
best-effort close, preserving the selected verification or previous-handle close
failure. The retained owner's close failures remain reportable.

### Restoring a failed copy

The default `copyFallbackRestore: "none"` preserves the existing fallback
contract: a failed copy can leave a partial destination. For state files where
preserving the old bytes is more important, choose `"restore-original"` and set
an explicit `maxRestoreBytes` memory budget. If the destination exists, fs-safe
snapshots it through a pinned descriptor, overwrites and mode-adjusts through
that same descriptor, and synchronizes the result. Any write, mode, or sync
failure triggers a byte-and-mode restore and another sync through the same
descriptor.

With mutation callbacks enabled, an `EIO` from destination `stat`/`lstat` after
successful truncation also attempts restoration through that retained descriptor.
Each restore write still requires live application authority and fresh exact
descriptor identity, regular-file, and configured hardlink checks. The failed
pathname observation is not retried to authorize restoration; no pathname is
opened, removed, or replaced. A successor at that name is left untouched.
`details.cleanup: "restored"` means the retained original file's bytes and mode
were restored and synchronized, not that the pathname still names it. The existing
`writing` receipt identifies that file; no `published` receipt is emitted for a
failed replacement. Restoration I/O failures report `"restore-failed"`, even if
the thrown error itself carries a `cleanup: "restored"` receipt from another
operation; the cause retains both the replacement and restoration failures.

Callback refusals, detected identity/type/link changes, and other metadata errors
remain terminal. Failed descriptor revalidation also stops restoration. These
cases can leave the retained file empty or partial with only a `writing` receipt;
before the first successful truncation, verification failure leaves it untouched.

With `syncTempFile: false`, an exclusive-create copy fallback does not report
success until its new destination writer closes successfully. This includes
`"restore-original"` when the destination did not exist. A close rejection or throw is
propagated exactly, including falsy values. The destination may already contain
all or part of the replacement, so a close failure does not prove that the old
destination survived or that the replacement was published. The outer atomic
operation still attempts identity-bound cleanup of its owned source temp; an
unverifiable or substituted temp remains preserved. If writing, mode adjustment,
or another earlier operation also fails, that earlier value remains the reported
failure and the destination close is attempted once. Successful synchronized
fallbacks and in-place `"restore-original"` replacements retain their existing best-effort final-close
handling.

Restore failures are `FsSafeError("helper-failed")` values with typed
`details.cleanup` set to `"restored"` or `"restore-failed"`. An original larger
than `maxRestoreBytes` fails with `too-large` before mutation. A missing
destination has no original to restore and follows the exclusive-create copy
fallback.

Restore snapshots use the pinned file's size as an allocation hint, with an
initial allocation capped at 16 MiB plus the overflow byte. Reads continue
through short reads and EOF, grow only as data arrives, and enforce the same
`maxRestoreBytes` budget even if the destination grows after its size was read.

## `replaceDirectoryAtomic`

Use an absent target for single-step publication. Replacing an existing tree
requires two renames. `backupPrefix` defaults to `.fs-safe-dir-backup-`.

```ts
import { replaceDirectoryAtomic } from "@openclaw/fs-safe/atomic";

await replaceDirectoryAtomic({
  stagedDir: "/srv/workspace/staging/snapshot-2026-05-05",
  targetDir: "/srv/workspace/snapshot",
});
```

Every publication requires the dedicated native identity-fenced,
descriptor-relative no-replace rename capability and readable retained
descriptors for the staged and target parents. Older bindings that expose only
the legacy four-argument no-replace rename fail with `helper-unavailable`
before target-parent creation or any other replacement effect. This applies
when the parents are the same or different. There is no JavaScript rename
fallback, and a cross-device rename still fails. Replacing an existing target
additionally requires usable native bounded owned-tree cleanup and a readable
retained descriptor for the original target.

If the target is absent, the helper publishes `stagedDir → targetDir` with a
single no-replace rename. If the target exists, it renames `targetDir` to a
randomized sibling backup and then renames `stagedDir → targetDir`. The target
name is temporarily absent between those two operations. A competing entry is
never overwritten. Publication rollback is attempted only when the staged
rename is known not to have committed and the target name is still absent; the
rollback itself is no-replace, so a competitor is preserved and the backup is
left for recovery.

Exact staged-directory identity and parent checks run before and after each
rename. On Windows, the native rename opens the source relative to the retained
parent, compares that handle's exact volume and file-index identity with the
pre-rename bigint receipt, and only then mutates it. POSIX does not provide a
rename operation that also compares an expected source inode, so on POSIX a
source-name substitution in the final check-to-rename gap can be moved briefly
and then detected by the post-rename verification. Similarly, a successful
rename can be followed by a verification error. Inspect the error's
`details.publication` value rather than treating rejection as proof that
publication did not happen.

A Windows source-identity mismatch is rejected before mutation, reported
publicly as `path-mismatch`, and treated as definitely uncommitted so an earlier
backup can be rolled back. Other `path-mismatch`-shaped native errors are not
assumed to be pre-commit failures; their publication outcome remains
indeterminate and observed competitors are preserved.

Any native rename error without explicit pre-dispatch provenance has an
indeterminate outcome, including ordinary errno such as `ENOENT`, `EEXIST`,
or `EACCES`: a remote filesystem may commit before losing its reply. The helper
does not guess whether that rename committed or perform another rename or
cleanup based on that guess; observed names are preserved for caller-directed
recovery. An error `details.backupPath`, when present, is only the attempted or
last-observed backup pathname. It does not prove that the path still exists or
still names the original directory.

After a verified commit, the original backup is removed through its retained
directory identity and bounded native traversal. Cleanup failures reject after
publication and can leave the backup. On POSIX, cleanup retains the
[bounded final-entry unlink limitation](temp.md#private-temp-workspaces).

Concurrent calls for the same resolved target are serialized inside the current
process so their backup, publication, and cleanup phases cannot interleave.
Other processes are not serialized; no-replace renames provide the competitor
boundary. On Windows, ordinary drive-relative staged and target paths are
anchored at entry before namespace-alias admission and resolution.
`backupPrefix`, when supplied, is sanitized as one path prefix and cannot contain
path separators or NUL bytes; the generated backup tail is randomized.

## `writeTextAtomic`

Writes UTF-8 text with the same defaults as `writeJson`. The normal path
syncs a sibling temp file, renames it, then syncs the parent where supported.
Both helpers enable the [permission-error copy fallback](#eperm-and-copy-fallback),
which can expose partial writes.
It delegates to `replaceFileAtomic()` with a smaller call shape, including its
pre-publication hook and staging-prefix options. Use `replaceFileAtomic()` when
you need mode preservation or a custom copy-fallback policy.

```ts
import { writeTextAtomic } from "@openclaw/fs-safe/atomic";

await writeTextAtomic("/srv/workspace/rendered.md", rendered, {
  mode: 0o600,
  dirMode: 0o700,
  trailingNewline: true,
});
```

| `WriteTextAtomicOptions` field | Default |
| --- | --- |
| `mode`, `dirMode` | `0o600` and `0o777 & ~process.umask()`. `"preserve"` uses the same rules as file replacement. |
| `trailingNewline` | False. True adds a newline if missing. |
| `durable` | True. False skips file and parent syncs for reconstructible data. |
| `tempPrefix`, `beforeRename`, `allowDrvfsRenameRecovery` | Same defaults and checks as `replaceFileAtomic`. |

## `movePathWithCopyFallback`

Rename a path. If the rename fails with `EXDEV` (cross-device), or `EPERM` on
Windows, fall back to
copying into a staged sibling path, renaming that staged path into place, and
then removing only the source entries that were copied. The fallback avoids
buffering regular files into memory and does not tighten the destination parent
directory mode. Staged file modes are applied through their still-open handles.
If descriptor-bound mode application fails, the staged path is removed and the
move fails before publication. A transient staged-path cleanup failure retains
an identity-bound process-exit cleanup retry.
The staging entry's initially admitted identity is checked before publication
and cleanup; a later substituted entry is preserved. Regular files are admitted
through their new descriptor. Node provides no creation descriptor for directories
or symlinks, so their first identity comes from an immediate pathname observation.
Replacement before that observation remains a best-effort detection gap: use a
parent protected from concurrent untrusted mutation or OS isolation. Each read
contributes only the bytes it returns. A short write resumes at the first
unwritten byte of that read. A write count outside the positive safe-integer
range or larger than the remaining request fails the move before publication.
On POSIX, staged directory modes are applied through no-follow directory
descriptors; on Windows, Node cannot portably open those descriptors and no
pathname `chmod` fallback is attempted, so directory modes remain subject to
Windows' `mkdir(mode)` behavior. Symlink sources are copied as links rather than
followed, including when the referent is absent; only a source proven to be a
directory is dereferenced for the destination-descendant guard.

```ts
import { movePathWithCopyFallback } from "@openclaw/fs-safe/atomic";

await movePathWithCopyFallback({
  from: "/srv/cache/blob.bin",
  sourceHardlinks: "reject",
  to: "/srv/persistent/blob.bin",
});
```

`sourceHardlinks` defaults to `"allow"`.

Use it when source and destination might live on different filesystems (containers, tmpfs, separate volumes).
On Windows, ordinary drive-relative `from` and `to` paths are anchored at entry;
publication receipts report the resulting absolute destination.
The hardlink policy is captured when the move starts. Changing or reusing the
options object later does not change the policy of an in-flight move.
`sourceHardlinks: "reject"` performs a recursive preflight capped at 50,000
entries before any mutation. Because link count and rename cannot be one atomic
portable operation, this mode always commits a fresh inode/tree through the
staged-copy route, even on one filesystem. Each regular file is checked again
after open and after copying, so a post-scan hardlink cannot become the
published target. A hardlink fails with `FsSafeError("hardlink")`; exceeding
the preflight cap fails with `FsSafeError("too-large")`.
If another writer changes source entries during the fallback, the staged copy
throws `ESTALE` before commit when possible. If the destination has already
been committed, cleanup still preserves the changed source entries and throws
`ESTALE`. Copied file and symlink manifests retain exact bigint identities and
nanosecond timestamps, so rounded file IDs cannot authorize copying or removal
of a different entry. Hardlink groups also use exact identities. Directory
manifests retain an exact bigint device/inode receipt from
copy admission. Each directory is rechecked after traversal, and the source root
is checked again before publication. Cleanup checks the same receipt before
removing children, then invokes mutation authority and rechecks the receipt and
directory type immediately before removal. Unknown Windows identity
components get at most one retry that retains known components; persistent
ambiguity fails closed before further removal. A directory that disappeared or
was replaced during child cleanup is reported as stale; an observed replacement
is preserved. Unrelated children
added to the original directory are preserved while unchanged copied children
are still removed. These pathname checks remain best-effort: they cannot make
the final identity check and removal atomic against another process.
When allowed source names are hardlinks to the same inode, each owned
unlink is verified through a remaining manifested alias and its exact resulting
identity becomes the next cleanup receipt. This accounts for the operation's
own link-count and ctime changes without suppressing unexpected external
mutations.
On Windows, opening a regular source may advance its ctime while all other
fingerprint fields match. That exception applies only to opening; post-copy
verification and cleanup retain their full fingerprint checks.
Copied aliases share each verified open-time update. Changes observed between
copies still reject instead of being mistaken for an owned open transition.

### Mutation authority and publication receipts

Pass `assertBeforeMutation` when a move depends on a revocable lease or another
caller-owned authorization. The helper captures the callback when called and
runs it synchronously after asynchronous preparation and identity checks,
immediately before each rename, source-file or source-symlink unlink, and
source-directory removal. `assertBeforeRename` remains available for callers
that only guard publication. When both are set, the rename check runs first,
then the mutation check, without yielding before dispatch.

The optional `onDestinationPublished` receives `{ path, dev, ino }`.

Throw to refuse the next mutation. The original error is propagated, including
errors with `EXDEV` or `EPERM` codes; an authorization failure never starts a
copy fallback. A genuine rename failure may still require a second authority
check before publishing the staged copy.

All three callbacks must return `undefined` synchronously. Returning a Promise,
thenable, or any other value fails with a `TypeError`; rejected asynchronous
results are consumed. Perform asynchronous policy checks before calling the
helper and use the authority callback to recheck the current owner at each
mutation boundary. All callbacks are captured before the first await.
Copied source leaves are checked again immediately after authority returns and
before unlink is submitted. Supplying any of the three callbacks also
retains the original source-parent route and renews copied-directory ancestry
before cleanup. Substituted entries are preserved; pathname checks and unlink
remain a best-effort sequence, not atomic.

`onDestinationPublished` runs exactly once after a successful rename resolves,
before awaited post-rename directory checks or source cleanup. It receives a
frozen receipt with the resolved absolute destination path and the exact bigint
device/inode identity observed on the rename source after the synchronous
authority callbacks return and before dispatch: the source selected for a direct
rename, or the staged copy for fallback. Failed
rename attempts never emit receipts. The return contract remains `Promise<void>`.

The receipt records an observed identity, not authorization, durable storage,
or an atomic guarantee against concurrent pathname replacement. Before recovery,
recheck caller authority and compare the retained identity with a fresh bigint
stat of the destination. In particular, unknown Windows device/inode values
must not be treated as proof of ownership. Do not derive ownership from a new
post-failure snapshot alone.

A refused rename leaves the source and destination unchanged; any private
staged copy follows normal cleanup. If publication has already happened, a
callback error or later verification failure preserves the published destination
and stops further source cleanup. Revocation during cleanup leaves all
as-yet-unremoved source entries intact; entries already removed remain removed.
The caller retains the receipt even if the move later rejects and owns recovery
from this partial-move state. An observer that throws must retain its receipt
before throwing if recovery needs it.

Private staging and failed-stage cleanup belong to the helper. Authority
cannot cancel already dispatched I/O.

## Test injection

Use the `fileSystem` option on `replaceFileAtomic` or `replaceFileAtomicSync`
to observe operation order or simulate failures in tests. If the adapter
forwards calls to Node, run the test in a fresh temporary directory and
remove it in `finally`.

The synchronous adapter type `ReplaceFileAtomicSyncFileSystem` includes an
optional `fchmodSync` method.

Async `open()` must supply `FileHandle.chmod()`. On POSIX support no-follow
directory descriptors. The owner never retries a failed close. If handoff
opened a replacement first, it gets one best-effort close.

Custom sync adapters need `fchmodSync` for explicit file modes, numeric POSIX
directory modes or mode preservation. Missing support fails before creation.
With `dirMode: "preserve"` omission also requires existing parents. Otherwise
the parent still undergoes descriptor checks. Plain `node:fs` supports both
modes. Pinned copy fallback applies exact file modes despite umask.
