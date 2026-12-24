# root()

Bind operations to an existing directory you trust. Pass untrusted relative
names to a guarded Root operation. For `copyIn`, use `{ root, relativePath }`
for untrusted source names. String sources must be trusted absolute paths.
An earlier existence check cannot reserve a name.

```ts
import { root } from "@openclaw/fs-safe";

const fs = await root(process.cwd(), { mutationSymlinks: "reject" });
await fs.writeJson("state/run.json", { ready: true });
const state = await fs.readJson("state/run.json");
```

Use [reads](#reads) for contents or an owned handle, [writes](#writes) for
mutations and [inspection](#inspection-advisory) for point-in-time facts.

## Signature

`root(rootDir: string, defaults?: RootDefaults)` returns a `Promise<Root>`.
Per-call settings override defaults for that call except for additive denies
and assertions.

| Default | Initial value | Effect |
| --- | --- | --- |
| `symlinks`, `hardlinks` | `"reject"` | [Read policy](security-model.md#symlinks-read-side). Set `hardlinks: "allow"` only when other names are acceptable. |
| `maxBytes` | 16 MiB on reads | An explicit Root cap also limits streamed creates and imports. |
| `mutationSymlinks` | Operation-specific | Independent of reads. Use `"reject"` for uniform rejection. |
| `denyMutations` | None | Combine absolute `paths` and subtree `prefixes` with per-call denies. |
| `assertBeforeMutation` | None | Run the Root check before the call's check. |
| `mkdir` | True | Create missing parents for writes, imports, append and writable opens. |
| `mode` | New files `0o600` | Replacement inherits existing permissions unless overridden. |
| `durable` | True | Sync writes, creates, JSON variants, appends and imports. |
| `renameIdentity` | `"strict"` | [FUSE compatibility](writing.md#fuse-mounts-and-unstable-inode-numbers) for buffered `write` and `writeJson`. |
| `allowDrvfsRenameRecovery` | False | Review the [DrvFS exception](atomic.md#drvfs-hidden-rename-recovery). |

`maxBytes` accepts nonnegative safe integers or `Infinity`. Zero permits empty
input only. An omitted or undefined call cap preserves the Root default.

## Failure semantics

A missing root gives `not-found`. A malformed path or non-directory gives
`invalid-path`. A symlinked root resolves to its canonical directory. Exact
device and inode identify it. Replacement, or persistent unknown Windows
identity after reinspection, gives `path-mismatch`. Check for `FsSafeError`
before branching on [codes](errors.md#code-reference). Parsing, callbacks
and I/O can throw other values. A late failure can leave changes in place.

## The `Root` interface

```ts
fs.rootDir       // absolute lexical spelling of the configured directory
fs.rootReal      // its canonical real path (after symlink resolution)
fs.rootWithSep   // rootReal with a trailing separator, for prefix comparisons
fs.defaults      // the RootDefaults you passed
```

The path properties are readonly metadata. Each Root retains the canonical
directory and exact identity admitted when it was created; changing object
properties is not a supported way to retarget it. Create another Root to use a
different directory. The `defaults` reference is readonly, while the supplied
object's option values remain live for later calls.

Explicit path, data, and copy-source arguments select the operation. Properties
with those names in an options object do not replace them; a supplied source
Root retains ownership of source admission and read policy.

### Reads

```ts
fs.read(rel, options?)         // { buffer, containment, exactIdentity, realPath, stat }
fs.readBytes(rel, options?)    // Buffer
fs.readText(rel, options?)     // string
fs.readJson<T>(rel, options?)  // parsed T
fs.open(rel, options?)         // { handle, containment, exactIdentity, realPath, stat, [Symbol.asyncDispose] }
fs.readAbsolute(absPath, options?) // ReadResult; absPath must already be inside the root
fs.reader(options?)            // (path) => Promise<Buffer>; useful for loader APIs
fs.walk(rel, options)          // root-bounded AsyncIterable<{ relativePath, kind, size }>
```

`walk()` is the root-bounded recursive iterator, with budgets, cancellation,
and symlink/filter policies. Default `order: "sorted"` enumerates and sorts all
names in each directory even with an entry budget; use `order: "filesystem"`
for bounded memory in wide directories. See [Root-bounded walking](walk.md#root-bounded-async-iteration)
for truncation, callback, and directory-error contracts.

For streaming, [`open()`](reading.md#fs-open-rel-options) returns an owned
`FileHandle` in `handle`. Close it when finished. The caller enforces the byte
budget on this handle.

`open()`, `read()`, and `openWritable()` results include
`containment: "best-effort"`. The field reports the mechanism used; see the
[security model](security-model.md#containment-guarantees-by-platform).
Absolute reads must resolve inside. `readAbsolute` and `reader` accept either
the configured spelling (including a link or junction) or the canonical root.
Windows case variants require the same directory identity. Absolute `~`
components are literal. Relative `~/file` expands home and must remain inside.
Use `./~/file` for a literal name.

With `"follow-within-root"`, a later `..` applies to the resolved link target.
Default policy rejects links even if lexical normalization would hide them.
Both link policies support `"follow-parents-within-root"` independently.
It permits contained parent aliases and rejects a final link, even dangling
or entering through an absolute alias. No separate preflight is needed.
[Write-side checks](security-model.md#symlinks-write-side) and mutation are
separate operations. A hostile peer can swap a parent before a JavaScript
mutation and cause an outside effect before detection. Use OS isolation.

Text helpers default to UTF-8. Set `encoding` per call.

### Writes

```ts
fs.write(rel, data, options?)            // overwrite-ok atomic write
fs.create(rel, data, options?)           // throws "already-exists" if target exists
fs.writeJson(rel, value, options?)       // JSON.stringify + atomic write
fs.createJson(rel, value, options?)      // create() variant of writeJson
fs.append(rel, data, options?)           // append text/buffer; syncs before close by default
fs.copyIn(rel, source, options?)         // trusted source path or RootCopySource object
fs.openWritable(rel, options?)           // FileHandle for streaming writes; supports await using
fs.move(from, to, options?)              // rename within the root; native-backed no clobber by default
fs.remove(rel, options?)                 // unlink file, rmdir, or bounded recursive removal
fs.mkdir(rel, options?)                  // mkdir -p (creates missing parents)
fs.ensureRoot(options?)                  // checks the root itself, takes no path
```

See [write options](writing.md#write-options) for visibility, modes and sync.
Buffered `create` and `createJson` support [atomic publication](writing.md#atomic-buffered-creation).
Only those calls and [streamed create](writing.md#streamed-creation) accept
`durable: "file"`. `write` and `writeJson` take booleans even with `overwrite: false`.

[openWritable](writing.md#openwritable-for-streaming) defaults to `writeMode: "replace"`.
That truncates an existing file before returning its handle. Choose `"update"`
to keep existing contents or `"append"` to add to the end. Close the handle.

`remove` leaves nonempty directories unless recursive.
Recursive removal is incremental and defaults to filesystem order, 100,000
entries and depth 64.

Root operations that choose a new destination reject a leading Windows
drive-relative spelling such as `C:name` on every platform. This applies to
`write`, `create`, `append`, `openWritable`, `mkdir`, `copyIn`, and the
destination argument of `move`. In particular, `copyIn(path.basename(source),
source)` can reject a legal POSIX basename such as `c:photo.png`; callers that
derive portable destination names from host files must sanitize or map that
basename first.

On Windows, every Root pathname admission also rejects NTFS alternate-data-stream
and directory-index aliases: relative names containing `:`, or absolute names
with a colon beyond the single rooted drive designator, fail with
`invalid-path` before filesystem access. This includes spellings such as
`file:stream`, `dir::$INDEX_ALLOCATION`, and `dir:$I30:$INDEX_ALLOCATION`.
Rooted drive, UNC, and extended-drive paths keep their existing handling, and
the separate device/network policies remain in force. Ordinary colon-bearing
names remain valid on POSIX where the operation's existing drive-relative rule
does not otherwise reject them.

### Directory access for migrations

`mkdir`, `ensureRoot`, `create`, and `createJson` accept `private: true`; see
[Creation](creation.md) for permission checks and native requirements.
`mkdir(rel, { accessFrom: { path: sourceRel, exclusiveAccess: true } })` creates an empty directory with the
source directory's owner, group, permission bits, and supported ACLs. Both paths
must be relative to the same Root, without `..` segments or symlinks, and directory
metadata snapshots require readable directories. Missing
parents use ordinary `mkdir` semantics. The new directory is created with owner-only
access, given the source access policy, and published without replacement. An existing destination succeeds only when
its access settings already match. Under the default `ownership: "exact"`, existing entries and their contents are never
modified. This option cannot be combined with `private: true`. `ensureRoot` can
use it to verify the existing root's access without changing it.

`exclusiveAccess: true` declares that the caller excludes untrusted writers from
the source and destination directories, their namespace ancestry, and every
temporary directory created by the operation beside the destination, including
the temporary directories' contents, for the entire operation. This is a
required precondition for this migration operation, not a lock acquired by
fs-safe. Use an existing lifecycle owner to stop untrusted writers before the
call; `assertBeforeMutation` can recheck that owner's admission guard.

Migration owners on local, ownership-enabled APFS can explicitly select
`accessFrom: { path: sourceRel, exclusiveAccess: true, ownership: "caller-observed" }`.
This mode accepts the ownership visible to the calling process because macOS can
report stored unknown IDs as the caller's effective IDs. It requires no extended
ACL and permission bits where the owner includes every group permission and the
group includes every other-user permission. It writes the observed IDs to the
destination, including an existing destination whose observed policy already
matches. A mismatched destination remains untouched. The source is never
normalized or changed, including when both paths name the same directory.
Owner, group, and mode are submitted together through Darwin's descriptor-bound
security operation, so the kernel decides whether the complete policy is allowed.
This mode is intended only for migration-owned directories and can narrow
historically ambiguous ownership; use the default when exact stored ownership
must be retained. Other filesystems and unsupported policies fail explicitly.

Access preservation requires the native helper. Linux and Android preserve
POSIX access and default ACLs on ext, XFS, Btrfs, and tmpfs filesystems, and
reject ambiguous overflow ownership IDs or unmapped ACL principals. macOS requires
effective UID 0 to observe legacy unknown ownership exactly, and supports local
APFS and HFS volumes with ownership enabled and directories without
extended ACL entries, including on the newly created stage. Local Windows NTFS
requires persistent ACLs and a verifiable owner, group, DACL, and access-related
SACL. The owner, group, DACL entries, and inheritance settings must be preserved.
A differing access-related SACL prevents creation. Other platforms and unsupported
ACL policies return `helper-unavailable`. Local publication requires atomic
no-replace rename. Insufficient ownership privileges return
`permission-denied`, and a different existing access policy returns
`permission-unverified`. Callers performing migrations can retain the source
subtree on these errors. A later publication or cleanup failure can leave a
completed destination or a named staging directory; retry checks an existing
destination without modifying it.
No-replace publication protects an existing destination name; it does not
provide a namespace lock or source-identity compare-and-swap. A detected identity change after publication
is reported as an error, and the destination is preserved for inspection.

### Confirmed Linux NFS migrations

`getNfsMountIdentity(fd)` from `@openclaw/fs-safe/advanced` checks an open directory
and returns the current boot and unique kernel mount identity for Linux NFS.
It returns `undefined` on other filesystems and platforms. A Linux kernel with
unique mount IDs and trustworthy procfs is required for NFS.

Use `accessFrom.nfs: { mountId, authoritativeAccess: true, ownerOnlyCreation: true }` only after verifying
that the client sees authoritative owner and group IDs, and that the server
uses only file mode permissions or exposes every access rule through the
supported POSIX ACL, NFSv4 ACL, and SELinux attributes. Verify that the server
honors owner-only directory creation even with inherited ACLs. Servers that can
grant other principals access during creation, such as NFSv4 ACL passthrough,
require a different migration path. On NFSv4 servers that translate POSIX ACLs,
a source can have a group-class mask with permissions unused by any entry.
Set `posixAclMode: true` only after verifying that the server uses POSIX ACL
mode updates: changing the group mode bits changes only the ACL mask, leaving
the underlying access grants intact. This lets the helper restore unused mask
bits after verifying the installed ACL. Other NFSv4 servers can omit this option.
The caller must exclude all other writers on every client through the entire migration and every retry.
The NFS operation validates the mount again, creates the final directory with
exclusive owner-only access, installs the source policy, and verifies both
directories. Existing entries are compared without changing them. An interruption
during access installation can leave an incomplete empty directory. Retain
the source and inspect the named destination before retrying an access mismatch.

`move(from, to, { resumeNfs: { mountId, source: { dev, ino }, exclusiveAccess: true } })`
moves a regular file through a no-replace hardlink and unlink on the same confirmed
NFS mount. Record the exact bigint source identity before the first call. Retry
with the same names, mount ID and recorded identity. The helper recognizes the
single original, the exact two-name pair, or the verified single destination.
A foreign destination, another link, or changed identity prevents further
mutation. An open reader can keep a hidden NFS link alive after source removal.
Close the reader and retry the same operation. A remount or host restart invalidates
the mount identity and requires the caller to re-establish its access contract.


### Live mutation authority

All mutation methods accept `assertBeforeMutation?: () => void`. Use it when a
lease, operation owner, or cancellation state can expire while filesystem
preparation is awaiting I/O:

```ts
const controller = new AbortController();
await fs.write("config.json", "{}\n", {
  assertBeforeMutation: () => controller.signal.throwIfAborted(),
});
```

The callback runs synchronously after awaited preparation, immediately before
each Root-owned mutation is dispatched: parent creation, file creation and
content writes (including private staging and streamed chunks), publication,
truncation, append, move, and removal. Buffered writes use bounded chunks and
recheck before every partial-write submission; file removal submits a direct
unlink request. Native calls that perform multiple filesystem steps are one
dispatch. No asynchronous wait separates the check
from that dispatch. A thrown value rejects the operation unchanged; a Promise,
thenable, or synchronous or asynchronous generator result rejects with `TypeError`
before that mutation. Returned generators are never advanced. Other synchronous
return values are ignored. Generator detection applies to generator objects
themselves, not proxy wrappers. Callbacks can run multiple times and must inspect
current authority during each call; return-value validation does not establish it.
Directory creation rechecks the retained parent after the callback and before
submitting mkdir, so a replacement is rejected before creating that component.
Overwrite moves recheck the retained root, parents, source identity and both
routes after the callback, including destination parents that were missing
during preparation. Removals recheck cancellation, retained ancestry and exact
leaf identity before dispatch; `force` tolerates a missing leaf, not replaced
ancestry. Removing an admitted hardlink still leaves its other names intact.

Already dispatched I/O cannot be revoked. Identity-checked cleanup, final
permissions, and durability finish under the existing operation owner even
after authority expires. Sidecar lock acquisition, recovery, and release for
`renameIdentity: "verify-content-with-lock"` are lock bookkeeping outside this
callback; content mutations still recheck after the lock is acquired. An
operation may leave already-created parent directories when a later check
rejects. A no-op such as `ensureRoot()` on the existing root does not require a
callback invocation. This is a dispatch fence, not a filesystem transaction or
a replacement for root confinement.

If cleanup also fails or cannot prove ownership of an entry, the existing
structured cleanup error takes precedence and retains the authority refusal
as its cause.

For `openWritable()`, the callback covers the library's parent creation,
exclusive creation, and truncation. The returned raw `FileHandle` belongs to
the caller, which must check authority before its own later writes.

### Denying paths

`denyMutations` gives `denied-path` on a match. [Deny rules](writing.md#denying-mutations)
preserve spelling and canonicalize existing ancestors. For missing suffixes,
case and NFC/NFD equivalents match conservatively. Read-only observation can
distinguish ASCII variants in an existing parent. No probe files are created.
Empty, unreadable or future parents may therefore block distinct names.
Existing distinct canonical ancestors stay distinct. Checks refresh after
callbacks and mutations. Filesystem-specific equivalents such as HFS+ ignorable
formatting characters fall outside this rule.

`move()` snapshots its merged default and per-call mutation policy before
asynchronous preparation. Later changes to the original policy objects or arrays
apply to subsequent calls. Use `assertBeforeMutation` for live revocation of an
in-flight move.

For writes, creates, streams, and copies, parent creation admits the prospective
file and each missing directory before creating that directory, including on the
Windows native route. An exact deny on an existing parent does not prevent using
that parent to write an allowed child. If a deeper missing parent is denied,
earlier admitted directories may remain; the denied directory and file are not
created. With `mkdir: false`, missing parents are never created. Native Windows
policy-aware creation requires the direct-child helper and fails with
`helper-unavailable` if it is absent.

All mutation methods also accept `mutationSymlinks`. `"reject"` rejects symlink
components; `"follow-parents-within-root"` resolves contained parent directory
aliases but rejects the final component if it is a symlink, including a dangling
link. Missing parent directories can still be created through a contained alias.
`move()` applies the policy to both source and destination. An omitted value
preserves existing behavior, including `remove()` unlinking a final symlink.
The read-only `symlinks` default does not change mutation behavior.

### Inspection (advisory)

```ts
fs.exists(rel)                   // boolean
fs.stat(rel)                     // PathStat
fs.list(rel)                     // string[]
fs.list(rel, { withFileTypes: true })  // DirEntry[]
fs.entries(rel, options?)        // nonrecursive AsyncIterable<DirEntry>, including symlinks
fs.resolve(rel)                  // absolute path inside the root, after canonicalization
```

Directory enumeration (`list`, `entries`, and `walk`) requires UTF-8 filenames.
A discovered name that cannot be represented losslessly as a JavaScript string
rejects with `invalid-path`, before looking up metadata through that name.
Streaming traversal may already have yielded earlier entries. Literal Unicode
replacement characters (`U+FFFD`) remain valid names.

These do not pin a later operation. During `stat()`, the exact selected target and
parent are checked around metadata collection; `list()` checks one exact selected
directory around the complete name/metadata batch instead of repeating containment
work for every child. A detectable redirection rejects with `path-mismatch` rather
than returning names or metadata from the replacement. Results remain advisory
after the call returns, so use the verb methods for the actual read or write.

`entries()` streams immediate children in filesystem order by default. It
supports cancellation, a physical-entry limit that throws on overflow, and
bounded sorted-name collection. It reports child symlinks without following
them; its `symlinks` option applies only to the selected directory path.
See [Directory entries](entries.md) for ordering, identity, and partial-result
semantics.

`resolve()` is the exception to the existing-object rule: because it selects a
location for later use, it rejects a leading drive-relative spelling. Reads,
`stat`, `exists`, `list`, `entries`, `walk`, `remove`, and the source argument of `move`
accept an existing POSIX filename such as `c:notes.txt`. For `move`, only the
new destination name is subject to the portable guard.

## Native helper mode

See [native mode selection](native-helper.md#modes) for fallback behavior and
[native-only operations](native.md#what-needs-the-native-binding).
