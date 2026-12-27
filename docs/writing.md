# Writing

Use a Root to change files under an existing directory. Choose the operation
by what other readers may see and whether you can replace an existing name.

```ts
import { root } from "@openclaw/fs-safe";

const fs = await root(process.cwd(), { mutationSymlinks: "reject" });
await fs.writeJson("state/run.json", { done: true });
await fs.append("logs/runs.txt", "finished\n");
```

## Write verbs

| Goal | Call | Visibility |
| --- | --- | --- |
| Replace text, bytes or JSON | `write`, `writeJson` | Old or complete new file by default. `overwrite: false` can expose partial bytes on JavaScript. |
| Claim a new name | `create`, `createJson` | Buffered JavaScript creation can expose partial bytes. Use [atomic creation](#atomic-buffered-creation) to stage first. |
| Publish an async byte source once | [Streamed creation](#streamed-creation) | Always staged. JavaScript may briefly expose an empty placeholder. |
| Import a file | `copyIn` | Staged, even with `overwrite: false`. |
| Modify in place | `append`, [openWritable](#openwritable-for-streaming) | Readers can see work in progress. |
| Change directory entries | `move`, `remove`, `mkdir` | No rollback on late failure. |

## Write options

These defaults apply to `write(rel, data, options?)` with `string | Buffer`. Pass
`encoding` and `overwrite` per call only. The other options in this first table
can also be set on `root()`.

| Option | Type | Default / behavior |
|---|---|---|
| `allowDrvfsRenameRecovery` | `boolean` | Off by default. Read the [DrvFS recovery limits](atomic.md#drvfs-hidden-rename-recovery) before opting in. |
| `assertBeforeMutation` | `() => void` | The [root assertion](root.md#live-mutation-authority) runs before the per-call assertion. |
| `mutationSymlinks` | `MutationSymlinkPolicy` | Omission preserves the operation's parent handling. See [write-side symlinks](security-model.md#symlinks-write-side). |
| `denyMutations` | `DenyMutationPolicy` | Merged with root-level denies. |
| `durable` | `boolean` | `true`; use `false` to skip file and parent fsync. |
| `encoding` | `BufferEncoding` | `"utf8"` for strings. |
| `mkdir` | `boolean` | `true`; creates missing parents. |
| `mode` | `number` | Inherited on replacement, otherwise `0o600`. |
| `overwrite` | `boolean` | `true`; `false` is create-only. |
| `renameIdentity` | `RenameIdentityPolicy` | `"strict"`. |

| Other calls | Option | Default and effect |
| --- | --- | --- |
| JSON | `space`, `replacer`, `trailingNewline` | Native `JSON.stringify` defaults plus a final newline. Set `trailingNewline: false` to omit it. |
| Buffered `create` and `createJson` | `atomic` | Off. Only these calls accept this switch. |
| `create`, `createJson` and `mkdir` | `private` | Off. See [private creation](creation.md). |
| Streamed create and `copyIn` | `maxBytes`, `signal` | No byte cap unless set on the Root or call. Supply a signal per call for cancellation. |
| `append` | `prependNewlineIfNeeded` | Off. Add a separator only between nonempty parts that lack one. |
| `openWritable` | `writeMode` | Default `"replace"` truncates after admission, before the handle returns. `"update"` keeps bytes and `"append"` adds to the end. |
| `move` | `overwrite` | **False**. Create the destination parent first. |

Buffered writes and creates ignore extra `maxBytes`. Extra `atomic` and
`private` properties do nothing on `write` or `writeJson`. Setting
`overwrite: false` on either selects ordinary create-only behavior. Use `create` or `createJson` with `atomic: true` to stage first.

## Errors and recovery

Catch [FsSafeError codes](errors.md#code-reference) selectively. This seed
can tolerate partial visibility and an existing file or directory.

```ts
import { FsSafeError } from "@openclaw/fs-safe";

try {
  await fs.createJson("config/seed.json", { enabled: true });
} catch (error) {
  if (!(error instanceof FsSafeError && error.code === "already-exists")) throw error;
}
```

For [atomic creation](#atomic-buffered-creation), inspect the publication
and cleanup details even on `already-exists`. A JavaScript hard link can
succeed and still report `EEXIST`, leaving both names in place.

| Failure | What to check |
| --- | --- |
| `already-exists` | A regular file or directory blocks creation. Other special files give `not-file`. Boundary, deny, hardlink and explicit link checks still take precedence. |
| `outside-workspace`, `denied-path`, `path-alias` | Check both spelling and canonical destination. A link followed by `..` can change the normalized target. Resolve an intended alias explicitly with `Root.resolve()`. |
| `path-mismatch` | Recheck identities and current contents before retrying. |
| `too-large` | Check byte or traversal limits. |
| `helper-unavailable` | Check [native capabilities](native.md). Never retry a failed move by enabling replacement. |

A rejection after publication can leave the complete file or a raced
replacement in place. Cleanup checks exact file and parent identities, including
large Windows indexes. It preserves replacements and unverifiable names.
Created parents may remain.

## Denying mutations

```ts
const fs = await root("/srv/workspace", {
  denyMutations: {
    paths: ["/srv/workspace/.env"],
    prefixes: ["/srv/workspace/.ssh"],
  },
});

await fs.write(".env", "x");       // throws FsSafeError code "denied-path"
await fs.remove(".ssh/id_rsa");    // throws FsSafeError code "denied-path"
```

Every mutation combines Root and call denies. Neither can clear the other.
`paths` matches exact absolute paths. `prefixes` also blocks descendants.
Spelling is preserved and comparisons canonicalize existing ancestors, so
a link does not bypass a deny.

For a namespace whose producer never follows links below a known directory,
capture an anchored subtree denial instead of resolving each protected suffix:

```ts
import { captureSubtreeDenial, root } from "@openclaw/fs-safe/root";

const cache = await root("/srv/cache");
const runtime = captureSubtreeDenial(cache, ["runtime", "sqlite/staging"]);
const workspace = await root("/srv/workspace");
await workspace.remove("expired", {
  denyMutations: { anchoredSubtrees: [runtime] },
});
```

Prefixes are non-empty slash-separated relative paths without `.` or `..`
components. The result is immutable and can be passed through structured-clone
worker messages. Receiving mutations revalidate its exact directory identity
and both its configured and canonical root paths. A replaced, moved, missing,
or unverifiable anchor refuses the mutation. Unreadable descendants do not
prevent an unrelated mutation while the anchor itself remains verifiable.

This is an opt-in no-follow namespace contract. Producers must create and use
paths beneath the same anchor without following descendant links. It does not
discover arbitrary symlink destinations or replace the dynamic semantics of
`paths` and `prefixes`. It grants no read/write authority and owns no descriptor
or cleanup lifecycle. An anchor check is repeated around mutation callbacks;
it is not a permanent OS handle guarantee or protection against hostile peers
between JavaScript checks.

POSIX pinned writes, creates and imports snapshot both policies before observing
paths. An exact directory deny blocks creating that directory, but permits
writing beneath it if it exists. With denies or explicit link policy, native
creation checks each missing component before creation and again before descent.
The actual selected parent must pass policy before staging or publication,
even if redirected after preflight.

Native writers pin the parent. JavaScript checks identity before and after
mutation and policy before dispatch. A hostile peer can redirect a pathname
between checks and cause an outside effect before detection. Use OS isolation.
`mkdir: false` never creates parents. Permitted relative in-root POSIX parent
aliases work with either backend for buffered writes, streams and copies.

## What replacement writes do

`write`, `writeJson` and regular `copyIn` stage a sibling under a name independent
of the destination length. Failure before rename leaves old contents untouched.
Windows buffered writes leave a missing destination absent while staging.
A writable file created concurrently can lose to `overwrite: true`. Before
rename the writer rechecks type, link count, access to a raced file, identities
and policy. After rename it verifies the result against the retained descriptor.
Lower-level helpers can opt into a [non-atomic fallback](atomic.md#eperm-and-copy-fallback).

### Windows link modes

For uniform rejection set `mutationSymlinks: "reject"`. With policy omitted,
native buffered replacement rejects final file links (`path-alias`) and can
reject parent junctions (`invalid-path`). The JavaScript writer (`off`, unloaded
`auto` or content verification) can follow admitted contained junctions and
replace the target of an unchanged contained link while preserving the link.
It reauthorizes the target before staging and publication when policy applies.
See [write-side links](security-model.md#symlinks-write-side).

Unknown Windows path identity requires an exact comparison against a reopened
descriptor, plus link and containment checks. This proof needs no byte read
and does not relax ordinary read checks.

### Permissions and durability

`write`, `create`, their JSON forms, `append` and `copyIn` choose `durable`
from the call, Root, then `true`. Explicit `undefined` keeps the Root setting.
`false` skips file and parent syncs on both backends without changing publication,
permissions or checks. Only use it for reconstructible data. A crash can lose
the change. Neither `move` nor `openWritable` uses this option.

Only `create` (buffered or streamed) and `createJson` accept `durable: "file"`.
This requires file sync even on `EPERM` or with Root sync disabled. Boolean modes can tolerate `EPERM`. Directory sync
remains best effort. A failed required sync before staged publication prevents
it. A later failure can leave a complete file.

With sync enabled, Windows replacement syncs staged content before rename and final mode through
the retained handle.

POSIX modes without read permission, including `0o000` and `0o200`, succeed:
final verification uses a descriptor retained by the writer rather than reopening
the published file. The requested mode is not relaxed for verification.
Publication verification compares exact bigint descriptor and pathname identities,
including large file indexes that cannot be represented by a JavaScript number.
With durability enabled (the default), native publication syncs content before rename and syncs the parent directory.
On macOS with the native binding, ordinary staged writes order file data before
publication with `F_BARRIERFSYNC`. The parent directory's `F_FULLFSYNC` drains
the same device, including the earlier file data. If directory persistence is
unavailable and tolerated, the retained file receives a full flush. A write
error during staging still prevents rename. A device flush or retained-file
failure can be reported after the complete file becomes visible. Strict
`durable: "file"` creation still requests a full file flush before publication.

Modes that retain owner read/write skip the extra mode-only file sync: after a
crash, the file may retain staged mode `0o600` instead of the wider requested mode.
Modes that remove owner read or write, and corrections of observed wider staging
permissions, keep the post-chmod file sync.
Later reads still obey OS permissions, and access checks on a pre-existing
destination are unchanged. The explicit FUSE compatibility policy still requires
a readable destination to prove matching content when rename changes its identity.

## Create without overwriting

`create` and `createJson` never inherit an existing mode. Native creation
uses a private stage and atomic no-replace rename. Ordinary buffered JavaScript
creation claims the name exclusively before writing. Failure cleanup removes
only the unchanged claim. If close also fails, this path preserves the earlier
write or verification failure. Close failure after success rejects and leaves
the complete file.

### Atomic buffered creation

```ts
await fs.create("config/seed.json", initial, { atomic: true });
await fs.createJson("config/settings.json", { enabled: true }, { atomic: true });
await fs.create("config/flushed.json", initial, { atomic: true, durable: "file" });
```

`atomic: true` stages all bytes first. It changes visibility only. Authority
checks continue through writes and publication. The same publication rules
apply to streamed creation and exclusive regular copies.

Native publication uses no-replace rename. JavaScript links the stage and
removes its verified temporary name in one turn. Other processes can briefly
see both names. POSIX pins the destination across stage close to avoid a
deferred NFS link, then rechecks identity and link count. Unreadable modes
can require retaining the original descriptor. If hardlinks are unavailable,
see [publication without hardlinks](#publication-without-hardlinks).

Atomic and streamed creates settle cleanup and close before returning.
Preserve [`StagedFileFailureDetails` receipts](staged-file.md), including those
inside a native `SuppressedError` cause. Cleanup failures retain the original
failure. A collision at the last JavaScript precheck prevents publication and
cleans the owned stage. An indeterminate link (even `EEXIST`) or native rename
requires preserving names for recovery. No later check, chmod or sync failure
authorizes deleting the published file.

### Streamed creation

```ts
async function* snapshotChunks(): AsyncGenerator<Uint8Array> {
  yield Buffer.from("first stored chunk\n");
  yield Buffer.from("second stored chunk\n");
}

await fs.create("restored/config.txt", snapshotChunks(), {
  mode: 0o600,
  maxBytes: 8 * 1024 * 1024,
  durable: false,
  signal: AbortSignal.timeout(30_000),
});
```

Pass an `AsyncIterable<Uint8Array>`. The writer borrows each slice, including
Buffers, counts actual bytes and finishes it before pulling again. Don't mutate
it earlier. No full buffering, encoding, writable handle, atomic opt-out or
content-based rename verification is available. Zero bytes allows only empty
input. Invalid limits fail before I/O. Existing-target preflight consumes no input.

The original signal and authority callback remain selected throughout the call.
The callback keeps the original options as `this`. Revoke through live state
or abort the original signal. Cancellation checks bracket pulls and precede
writes and publication. Authority is checked after waits and before partial writes.

Pass the signal to the producer too. Cancellation waits for pending work,
producer `return()` and cleanup of the verified unpublished stage. A stalled
producer can delay rejection. Producer errors survive successful cleanup.
Late cancellation cannot undo publication.

## Append in place

`append` creates even on empty input. For newline separation it checks the
string encoding (including UTF-16LE) or one LF byte for Buffers. It syncs
the file and, on creation, its parent unless disabled, then closes. A long-lived
append handle keeps kernel append semantics but cannot coordinate with external
rotation. Both calls use the creation and admission rules below.

## `openWritable()` for streaming

When `write` doesn't fit (very large outputs, slow producers), open a writable handle:

```ts
const opened = await fs.openWritable("logs/current.log", { writeMode: "append" });
try {
  for await (const chunk of source) {
    await opened.handle.appendFile(chunk);
  }
} finally {
  await opened.handle.close();
}
```

Pass `writeMode`, `mkdir`, `mode`, `denyMutations`, `mutationSymlinks` and
`assertBeforeMutation` as needed. Close the handle yourself. Use
[atomic helpers](atomic.md) for staged streamed replacement.

When creating a missing file, `require` mode uses an exclusive no-follow open
beneath a retained parent and verifies the same inode during handoff to the
returned Node `FileHandle`. `append()` uses this path too. Required creation
fails with `helper-unavailable` with an incomplete addon, or when a
restrictive mode or umask prevents that handoff without widening initial permissions.
Default `auto` retains its existing JavaScript creation path even when the addon
is loaded, and does not confine creation under hostile concurrency. Required creation confinement
does not upgrade the returned `containment: "best-effort"` label or provide a
transaction around later caller writes.

On Windows, fallback creation rejects an observed dangling final symlink before
opening it, preserving the missing referent even when it is outside the Root.
Create-only writes and standalone exclusive creators apply the same preflight;
exclusive creation treats an existing symlink as a collision. This check does not close the race
between inspecting the leaf and opening it. An existing contained final symlink
still follows the omitted-policy behavior described above.

The native creation syscall applies the requested mode and inherited ACLs.
If those kernel-created permissions prevent the subsequent FileHandle handoff,
the operation fails and attempts identity-bound cleanup; it does not widen an
inherited ACL with a later `chmod`.

For all three write modes, `mode` only selects new-file creation permissions,
defaulting to `0o600` when neither the call nor the Root supplies it. POSIX
permissions remain subject to the process umask; existing files are not chmodded.
The returned numeric `stat` records the admitted descriptor before caller writes.

On POSIX, existing-target opens use `O_NONBLOCK` as an admission safeguard so
a no-reader FIFO cannot stall regular-file validation. This does not change
ordinary regular-file write semantics. `replace` and `update` remain write-only
opens, including for mode `0o200` files; replacement truncation happens only
after type, identity, and boundary checks pass. Rejected existing paths are
never cleanup-owned or unlinked.

Identity admission uses bigint descriptor and pathname receipts even though the
public `stat` field remains a numeric Node `Stats` object. Windows retries an
unknown device or file index once while retaining known components, then rejects
persistent ambiguity. If admission of a newly created file fails, cleanup only
unlinks a pathname that still has the exact created identity; rounded aliases,
symlinks, and unknown identities are preserved.

## Copy a file

`copyIn(rel, source, options?)` takes a trusted absolute path or another Root's
`open` and `stat` capabilities. For synchronous exclusive copies with a retained
descriptor see [copyRootFileSync](copy.md#synchronous-guarded-file-copies).

```ts
const source = await root("/srv/templates");
const destination = await root("/srv/workspace");
await destination.copyIn("config/settings.json", {
  root: source,
  relativePath: "config/settings.json",
}, {
  overwrite: false,
  clone: "auto",
  mode: 0o600,
  signal: AbortSignal.timeout(30_000),
});
```

The source Root applies its read policies, including confinement and symlink
handling. `sourceHardlinks` overrides its hardlink policy only when supplied;
otherwise the source Root default is retained. The admitted source
descriptor stays open through copying and source-identity verification; copying
does not consume its current file position. Both forms enforce `maxBytes` while
reading, including when a file grows after admission, and use bounded buffers.
Copies have independent file data; changing either file cannot change the other.
Set `preserveSourceMode: true` to select the mode from the admitted source
descriptor. An explicit numeric `mode`, including `Root.defaults.mode`, takes
precedence. By default, copying retains the existing destination-mode rules.
The operation verifies source identity, not a coherent snapshot of concurrent
in-place edits. Keep the source unchanged when snapshot consistency is required.

| Option | Default | Choice |
| --- | --- | --- |
| `overwrite` | True for files | False stages an exclusive copy. The source is never hardlinked to the destination. |
| `sourceHardlinks` | Source Root policy or allowed for paths | Set `"reject"` to refuse multiple links. |
| `sourceSymlinks` | `"reject"` | `"copy-link"` copies literal link data from a string source only. |
| `preserveSourceMode`, `preserveMetadata` | False | Select independently. |
| `clone` | `"never"` | Byte copy without offload. `"auto"` tries cloning then offload or bytes when unavailable. `"always"` requires native cloning. |
| `onDestinationPublished` | None | Record publication before later checks. |

Cloning on APFS, supported Linux filesystems and same-volume ReFS leaves
policy and identity checks intact. Linux `FICLONE` denial with `EPERM` counts as
unavailable. Required cloning then gives `unsupported-platform`, as on other
Windows volumes. ReFS rejects named streams. See [clone and tail guarantees](copy.md#api).
File copies preserve bytes without encoding and do not require an immutable tree.

An already aborted `signal` prevents I/O. Cancellation during copying waits for
admitted reads and native work to settle, then cleans only the owned unpublished
stage. The final authority check runs before publication. Once publication has
occurred, later cancellation or verification failure preserves the destination.
The synchronous optional `onDestinationPublished` callback receives a frozen
`RootCopyPublicationReceipt` containing `{ path, dev, ino }`, with exact bigint identity immediately after
publication, before later checks such as source verification can fail. Callback errors also preserve the
published file and retain their original thrown value when cleanup succeeds,
including errors whose metadata cannot be inspected. Promise, thenable, and synchronous or asynchronous generator
results reject with `TypeError`; returned generators are never advanced. Other
synchronous return values are ignored. This receipt records an outcome; it does
not authorize removing a file that another actor may have edited. Application recovery and cooperative
locking remain caller-owned.

### Copy metadata and source links

| State | `preserveMetadata: true` | Permission selection |
| --- | --- | --- |
| POSIX access and modification times | Preserved | Not affected by `mode` |
| POSIX permission and executable bits | Not selected by this option | Existing `mode` / `preserveSourceMode` rules |
| Windows creation, access and write times | Preserved by native copying | Not affected by `mode` |
| Windows hidden, system, archive, temporary, offline, not-content-indexed | Preserved by native copying | Not affected by `mode` |
| Windows readonly | Not selected by this option | Existing `mode` / `preserveSourceMode` rules |
| Ownership, ACLs, POSIX extended attributes | Not copied | Existing destination policy |
| Windows sparse/integrity flags | Not set through metadata copying | Owned by the clone/FSCTL mechanism |

This applies to clones, native byte copies, and JavaScript byte copies. On
POSIX, native timestamp restoration retains nanoseconds; JavaScript restoration
uses Node's timestamp precision, as the portable tree copier does. On
Windows without the native metadata helper, JavaScript can restore only access
and write times; creation time and the non-permission attributes are not
preserved. Native `require` mode rejects a missing helper before publication.
The Windows attribute mask and POSIX timestamp conversion share the
[tree-copy implementation](copy.md#api); native tree copying has additional
metadata guarantees that this narrower option does not request.

`sourceSymlinks` defaults to `"reject"`, preserving the existing rejection of
symlinked absolute string sources with code `symlink` and message
`symlink not allowed`. There is no follow mode. Set
`sourceSymlinks: "copy-link"` to copy a source link itself, including a dangling
file or directory link. Its literal target remains data: copying never resolves
it. Windows uses the link's own directory attribute and copies the reparse
payload through the same native mechanism as `copyTree`.

```ts
await destination.copyIn("template-link", "/srv/templates/template-link", {
  sourceSymlinks: "copy-link",
  preserveMetadata: true,
});
```

Link destinations are always exclusive. Omit `overwrite` or set it to `false`;
explicit `overwrite: true` with a link source fails with `invalid-path` before
mutation. Regular files retain the usual overwrite behavior. Destination Root
confinement, denied paths, parent-link policy, and mutation-authority checks
apply to copied links too.
macOS link permissions use the selected mode on the link itself; Linux link
permissions remain fixed by the kernel. The link target's permissions are never
changed.

`"copy-link"` requires an absolute-path string source. A `{ root, relativePath }`
source fails with `invalid-path` before either source method is called or a
destination is mutated: its `open` and `stat` capabilities cannot expose literal
link text or Windows link type without following the link. With the default
`"reject"`, capability sources continue to use their own Root read policies.

macOS and Windows link copying requires native support and otherwise reports
`helper-unavailable` before destination mutation. macOS `link(2)` follows its
source, so it cannot publish dangling symlink inodes exclusively. Linux can
publish the staged symlink inode with guarded hardlink/unlink when native
support is off or automatic no-replace rename is unavailable. This has the
same documented pathname identity windows as the JavaScript write fallback;
no operation follows the link target. Successful native publication uses
no-replace rename. No link publication uses the regular-file placeholder
fallback.

### Publication without hardlinks

For staged JavaScript no-replace copies and writes, `EACCES`, `EPERM`, `EXDEV`,
`ENOTSUP`, `EOPNOTSUPP`, and `ENOSYS` from the link operation permit a
**placeholder-rename** fallback, including Android/Termux hardlink restrictions.
It exclusively creates a mode-`0600`, no-follow destination, closes it after
capturing its exact identity, rechecks the parent and stage, and requires the
same empty, singly linked regular placeholder before renaming the completed
stage over it. A real creation-permission failure still rejects. `EEXIST` from
the link operation does not permit fallback or establish non-publication.

An empty placeholder is observable before the atomic replacement, and a crash
can leave that placeholder and the completed stage. Detected placeholder swaps
reject without removing foreign entries; failed pre-rename operations remove
only a verified owned empty placeholder. Failed cleanup reports `helper-failed`
with `details.publication: "not-published"` and `details.cleanup: "failed"`.
After rename, verification requires the stage name to be absent and the target
to retain the staged identity; the complete published file is preserved on failure.

These pathname checks are best-effort, not compare-and-swap: a same-directory
writer can replace the placeholder after the final check, and rename can replace
that intervening file or symlink (without following it). Protect the parent from
untrusted mutation when strict concurrent no-clobber is required. This fallback
preserves existing receipt shapes; `RootCopyPublicationReceipt` reports identity
and path, with no method or fallback field.

## Move, remove and create directories

### `fs.move(from, to, options?)`

Rename one path inside the root to another. Defaults to no clobber:

```ts
await fs.move("incoming/foo.txt", "archive/foo.txt");
```

Both paths must stay inside the root. Create the destination parent first.
Pass `overwrite: true` only when you intend to replace a destination. Never
retry a failed move with replacement just because the first call rejected.

Mutation policy is captured at call start; changes to caller-owned denial arrays
apply to later moves. For live cancellation or revocation, throw from
`assertBeforeMutation` immediately before dispatch.

The default no-clobber mode supports regular files and directories and requires
the native helper. It admits both parent directory descriptors and first uses
descriptor-relative no-replace rename. If the helper or safe parent admission
is unavailable, the call fails with `helper-unavailable`. After dispatch it
rechecks both parent identities; rejection does not imply rollback.

On Linux and Android, when the filesystem rejects `renameat2(RENAME_NOREPLACE)`
as unsupported and the addon provides a fallback, `auto` retains the parents
and rechecks the source identity before falling back:

- Regular files use `linkat` without following symlinks, verify the exact
  source/target inode pair with two links, then recheck the source before
  `unlinkat`. Existing targets cannot be overwritten. Only this intermediate
  pair permits two links; admission and completed publication require one.
  Denied or unsupported hard links fail closed, naming both capabilities.
- Directories recheck that the target is absent and use plain `renameat`.
  A concurrent non-empty directory or non-directory target rejects as
  `already-exists`. **A concurrently created empty directory can be replaced.**
  A trailing slash on the direct-child source requires a directory at syscall
  time, even after a file or symlink substitution. Source identity checks and
  rename/unlink are separate syscalls,
  not source-name compare-and-swap; use exclusive namespace ownership or OS
  isolation against hostile actors in the final check-to-syscall window.

`require` does not take these fallbacks. Use
[`isNoReplaceUnsupported(error)`](errors.md#unsupported-no-replace-moves) to
classify a capability refusal. If the link/unlink fallback reports a failure
after creating the target, inspect `details.publication` and `details.sourceRemoval`.
Later parent verification or descriptor cleanup can also fail after a move
without those details. Recheck both names, identities, and your authority before
recovery. There is no automatic rollback or crash-durability guarantee.

Linux without `openat2` uses the [guarded native parent walk](native.md#linux-without-openat2).
The move uses `renameat2(RENAME_NOREPLACE)` or the Linux auto fallbacks above;
parent resolution reports the documented `best-effort` containment class.
Disabling the addon still makes no-clobber moves unavailable.

Both selected canonical endpoints are admitted inside the retained Root after
native parent admission. With `mutationSymlinks: "reject"`, both full operation
paths are rechecked after the live mutation-authority callback and before
dispatch. The Root and retained parents are fenced again after any such callback.
These checks retain the documented final check-to-syscall race.

For `{ overwrite: true }`, `require` mode retains both parents, checks the source
identity relative to its parent, and renames through those descriptors (or the
corresponding Windows handles). It then rechecks the parents and destination
identity. `require` rejects with `helper-unavailable` if this operation's native
entry point is absent. In `off` and default `auto`, the JavaScript path checks both parent directories
before and after the rename. A failed post-operation check rejects even though
the rename may already have completed; rejection does not imply rollback.

### `fs.remove(rel)`

Unlink a file or `rmdir` an empty directory. Non-empty directories throw `not-empty`. For atomic directory replacement, use [`replaceDirectoryAtomic`](atomic.md#replacedirectoryatomic).

Before a nonrecursive JavaScript fallback removal, fs-safe retains exact
Root-to-parent directory identities, with canonical endpoint checks at Root and
the immediate parent. It rejects a parent redirected through a symlink or
junction before `unlink` or `rmdir`, even with `force: true`, and rechecks the
retained ancestry after the operation settles. The entry may already have been
removed when that final verification rejects.

```ts
await fs.remove("logs/yesterday.log");
await fs.remove("snapshots/empty-dir"); // ok
await fs.remove("snapshots/full-dir");  // throws not-empty
```

For a tree, opt into bounded recursive removal:

```ts
await fs.remove("scratch/finished-job", {
  recursive: true,
  force: true,
  maxEntries: 20_000,
  maxDepth: 32,
  mutationSymlinks: "reject",
  signal: AbortSignal.timeout(30_000),
  assertBeforeMutation: () => assertJobLeaseCurrent(),
});
```

| Option | Default / behavior |
| --- | --- |
| `recursive` | `false`; opt in to removing non-empty directories. |
| `force` | `false`; `true` tolerates missing targets and vanished child entries. Other errors still reject. |
| `order` | `"filesystem"`; `"sorted"` collects and sorts child names lexicographically before descending. Requires `recursive: true`. |
| `maxEntries` | `100_000` in recursive mode; counts the requested target and every encountered child, including directories and symlinks. |
| `maxDepth` | `64` in recursive mode; the requested target has depth 0 and each child adds one. An empty directory at the limit can be removed. |
| `signal` | Stops traversal and new mutations when aborted. Already dispatched work settles and directory handles close before rejection. |

Budgets must be non-negative safe integers or explicit `Infinity`, and require
`recursive: true`. Omitted budgets retain their finite defaults. An entry or
depth limit throws `too-large` before processing the over-budget entry.
Once the parent is admitted, `maxEntries: 0` rejects before inspecting even a
missing requested entry; `force: true` does not bypass that budget.

The default filesystem order streams each directory once, using memory and open
handles proportional to depth rather than directory width. Sorted order also
enumerates each directory once, but collects its names before descending and
deletes directories after their children. It uses JavaScript's default string
sort, not locale collation. Collected names consume the shared entry budget,
including sibling names still pending while an earlier directory is traversed.
With a finite budget, collection overflow rejects before processing that
directory's children; one extra name distinguishes an exact limit from overflow.
An `Infinity` entry budget uses a bulk name read while retaining the opened
directory handle and identity checks. Sorted mode retains collected names, so
unlimited budgets also permit unlimited name storage.

Sorted traversal preserves lexicographic processing, not the incidental syscall
timing of a caller that repeatedly rescans parent directories. Each child is
inspected when visited. Newly added entries can make the final `rmdir` fail with
`not-empty`; the operation does not retry indefinitely.

Recursive removal never follows a discovered symlink or junction. With an
omitted `mutationSymlinks` policy it unlinks that entry, preserving the existing
nonrecursive behavior. Both explicit mutation policies reject discovered links.
`follow-parents-within-root` permits aliases only in the requested target's
parents, and still rejects a final link. Root and per-call `denyMutations` policies
remain additive; a denied descendant prevents removal of the enclosing requested
tree before any entry is removed.

The operation retains exact identities for the traversal directories and each
observed target. Swapped or missing ancestors reject even with `force: true`;
an abort reason or authority refusal carrying `ENOENT` is not treated as absence.
Authority is rechecked immediately before each direct `unlink` or `rmdir`
dispatch. Directory handles close before their directories are removed, including
on Windows. If both traversal and close fail, `SuppressedError` retains both
failures. Directory-stream filesystem errors use the same removal codes as
`unlink` and `rmdir`, with the original error in `cause`; caller abort and
authority refusals retain their original values.

When `force: true` encounters a missing directory during an `opendir` or read,
it closes any open stream and reaches the ordinary final target check. The
surviving ancestors and original target identity are checked again; a replacement
is never accepted as a missing directory. An actually vanished child does not
prevent processing later siblings.

Filesystem failures normalized by the recursive removal owner and its direct
symlink rejections carry additional `FsSafeError.details` context:

```ts
type RemoveFailureDetails = {
  operation: "remove";
  phase: "enumerate" | "inspect" | "remove";
  relativePath: string;
};
```

`relativePath` is relative to the requested removal target, using host path
separators: `""` identifies that target and `"nested/link"` identifies a child
on POSIX. It does not replace caller spelling with the canonical Root path.
`enumerate` covers directory stream operations, `inspect` covers initial child
observations, and `remove` covers final identity checks and unlink/rmdir failures.
The existing error codes, messages, and causes remain unchanged. Errors that
already have their own identity, including caller authority and cancellation
reasons, are propagated without adding or changing their details. Context is
diagnostic; it is not permission to retry or mutate an entry.

Removal is incremental, not atomic. A later budget, cancellation, identity, or
filesystem failure does not restore already removed entries. Required-mode POSIX
removal checks the entry without following links and uses `unlinkat` relative
to a retained parent; empty directories use `AT_REMOVEDIR`. Recursive native
removal enumerates through retained directory descriptors and retains its
ordering, budgets, abort checks, and denied-descendant preflight. Linux descent
requires `openat2` with `RESOLVE_NO_XDEV`; macOS checks mount identity.

Windows nonrecursive removal checks the identity of the exact handle opened
relative to the parent and deletes that object with `FileDispositionInfoEx`,
without following a final reparse point. `require` rejects recursive removal
on Windows and on Linux without that mount-bounded capability. `off` and default
`auto` retain the JavaScript implementation even when the addon is loaded: its pathname checks are best-effort
against a hostile concurrent process and cannot prevent every outside side
effect. POSIX native deletion is also not an atomic expected-inode conditional
unlink. See the [platform matrix](security-model.md#native-root-mutation-capabilities)
for the precise parent-pinning guarantee and remaining same-call limitations.

### `fs.mkdir(rel)`

`mkdir -p`. Creates missing parents. An existing regular file at the requested
directory name rejects with `not-file` in every native mode and remains unchanged.

`require` mode creates each missing component relative to a retained directory,
opens the child without following a final symlink, and checks its identity before
continuing. Windows private creation retains its protected native creator,
which verifies the admitted parent identity and calls handle-relative
`NtCreateFile` with a protected security descriptor. `require` refuses a missing
native capability; default `auto` retains its existing best-effort path and does
not confine mkdir under hostile concurrency.

```ts
await fs.mkdir("snapshots/2026/05");
```

Pass `{ private: true }` to create missing components with private permissions.
An existing requested directory must already satisfy that policy; fs-safe does
not repair it or change existing ancestor permissions. Concurrent creators may
reuse the winner only after it passes the same checks.

Buffered, streamed, and JSON `create` calls also accept `private: true`.
New POSIX directories default to `0700` and files to `0600`; conflicting
group/world or privilege bits are rejected before creation. Restrictive
owner-only file modes remain available through `mode`. On Windows, creation
uses protected ACLs rather than interpreting POSIX mode bits as access rules.
This does not change `create`'s no-overwrite behavior or select its durability
policy. See [creation](creation.md) for supported backends and owned descriptors.

### `fs.ensureRoot()`

Check the root directory itself with `fs.ensureRoot()`. The optional argument
is a `RootMkdirOptions` object. Use `mkdir()` for a subdirectory. The root must
already exist when you construct the handle.

For `accessFrom` on either directory call see [Root writes](root.md#writes).

## Common patterns

### Replace if changed

Compare contents only when a single writer controls the file. Propagate
policy, size, and I/O failures so they cannot trigger a replacement.

```ts
import { FsSafeError } from "@openclaw/fs-safe";

const next = JSON.stringify(state);
const prev = await fs.readText("state.json").catch((error) => {
  if (error instanceof FsSafeError && error.code === "not-found") return undefined;
  throw error;
});
if (prev !== next) await fs.write("state.json", next);
```

### Publish a directory

For guarded whole-directory publication, use
[`replaceDirectoryAtomic`](atomic.md#replacedirectoryatomic). Replacing an
existing target is a two-rename protocol with a temporary target-absence
interval and conditional no-replace rollback, not a transactional
commit-or-rollback.

## FUSE mounts and unstable inode numbers

Some FUSE mounts such as rclone change inode across rename. If repeated stats
remain stable but strict verification fails with `path-mismatch`, cooperating
writers can opt into `renameIdentity: "verify-content-with-lock"` on the Root
or call.

```ts
const fs = await root("/mnt/rclone-workspace", {
  renameIdentity: "verify-content-with-lock",
});

await fs.write("state.json", body); // succeeds on rclone FUSE
```

The guarded JavaScript writer holds `.fs-safe-write-<sha256>.lock` in the
canonical Root for the entire write. It accepts a changed rename identity
only if rereading the destination yields the requested SHA-256 digest. Later
identity checks stay strict. This requires readable content. It proves neither
object identity nor descriptor-relative containment. Never rely on this advisory
lock against untrusted same-UID writers.

Windows `Root.write()` and `Root.writeJson()` honor this policy both as a Root default and as a per-call option. The Windows buffered writer acquires the same Root compatibility lock before creating parents or staging content. It keeps staging writable until publication, then applies the final mode through the retained destination descriptor. When content verification accepts a changed rename identity, that destination remains pinned through file sync, parent sync, and final strict identity checks.

The Windows buffered compatibility path resolves permitted in-root aliases before choosing its lock and binds publication to that effective destination. With the existing lock protocol, effective path components beneath the Root must contain only lower-case ASCII letters, digits, `.`, `_`, or `-`, with no trailing `.`. Unsupported spellings, including missing upper-case or non-ASCII names, fail with `path-alias` before mutation; no filesystem case-sensitivity or Unicode-folding behavior is guessed. This restriction does not apply to strict writes. Opaque Windows pathname identities still use strict verification against the retained original descriptor: they never, by themselves, authorize content-based acceptance of a replacement.

Lock recovery is fail-closed. If a process crashes and leaves the root-level `.fs-safe-write-<sha256>.lock`, a later write reports the stale lock instead of deleting it based on a host-local PID. Recover only under external authority that excludes every competing writer; see [File lock](sidecar-lock.md#stale-recovery-guarded-remove-if-unchanged).
