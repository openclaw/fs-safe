# Temp workspaces

Use `withTempWorkspace` for scratch files that should disappear when a job
finishes. Supply a private parent. To pick one under the system temp directory,
call `resolveSecureTempRoot` first.

```ts
import { resolveSecureTempRoot, withTempWorkspace } from "@openclaw/fs-safe/temp";

const rootDir = resolveSecureTempRoot({ fallbackPrefix: "my-app" });
const bytes = await withTempWorkspace({ rootDir, prefix: "build-" }, async ws => {
  await ws.writeText("input.txt", "data");
  return await ws.read("input.txt");
});
```

| Need | Use |
| --- | --- |
| Cleanup after success or failure | `withTempWorkspace` or `withTempWorkspaceSync` |
| Inspect the cleanup result or keep several files across calls | [tempWorkspace](#tempworkspace) or `tempWorkspaceSync` |
| Give a producer one temporary pathname | [withTempFile](#withtempfile) or [tempFile](#tempfile) from the advanced entry |
| Publish output under a final name | [Sibling temp writes](#sibling-temp-writes) |

## Private temp workspaces

| `TempWorkspaceOptions` field | Default | How to choose |
| --- | --- | --- |
| `rootDir` | Required | A trusted parent, never shared `/tmp` itself. |
| `prefix` | Required | Sanitized before adding a unique suffix. |
| `dirMode` | `0o700` | New workspace only. POSIX rejects group or world write. `"preserve"` uses the default. |
| `mode` | `0o600` | Mode for file writes. |
| `cleanupSafety` | `"compatible"` | Choose `"require-bounded"` to refuse pathname-recursive cleanup. Native `require` alone does not enforce bounded cleanup. |
| `trustedWritableAncestors` | Empty | Only for [externally isolated ancestors](#externally-isolated-ancestors). |

### Errors and cleanup results

`not-owned` and `insecure-permissions` identify the offending directory, observed
owner or mode and expected policy. Move the root or have an administrator
restore safe ancestry. Don't take over another user's directory or make
shared system temp private. Unknown effective UID gives `permission-unverified`.
Unavailable required cleanup support gives `helper-unavailable`.
If native cleanup was selected but the filesystem cannot quarantine without
replacement, native `require` reports `helper-unavailable` and leaves the
workspace in place even with `"compatible"`.

A workspace read reports `not-file` for non-regular targets and distinguishes
`not-found`, `hardlink` and `symlink`. Operational `read-failed` errors carry
the Node error in `cause`.

### `tempWorkspace`

Use manual cleanup in `finally` for an audit or retention decision.
Scoped helpers and disposal ignore the returned status.

```ts
const workspace = await tempWorkspace({ rootDir: "/var/lib/app/tmp", prefix: "restore-" });
try {
  await restoreInto(workspace.dir);
} finally {
  const cleanup = await workspace.cleanup();
  if (cleanup === "identity-mismatch") {
    alertOperator("restore workspace path was replaced; replacement preserved");
  } else if (cleanup === "indeterminate") {
    alertOperator("restore workspace cleanup could not establish safe completion; inspect retained entries");
  }
}
```

| Result | Meaning |
| --- | --- |
| `"removed"` | Removed successfully. Later calls return `"missing"` even if the name reappears. |
| `"missing"` | The workspace was absent. |
| `"identity-mismatch"` | The public name changed under a stable parent. Cleanup preserved the replacement. |
| `"indeterminate"` | Ownership or completion is uncertain. Inspect retained artifacts under exclusive authority. |

Other results stay stable. Compatible recursive removal propagates even falsy
thrown values. The next call returns `"indeterminate"` without retry. A terminal
descriptor-close error can take precedence. Cleanup never repairs permissions.
Restrictive modes and inaccessible descendants can prevent either strategy
from finishing.

### Workspace files

`dir` names the directory and `path(name)` resolves a leaf. `write` accepts text
or a `Uint8Array`. `writeText` and `writeJson` (optional `trailingNewline`)
also return the written path. `read` returns a Buffer. Only async workspaces
have `copyIn(name, absoluteSource)` for guarded atomic import.
`store` is a private [FileStore](file-store.md) view, or `FileStoreSync` for
sync callers. The workspace owns cleanup. Use `await using` or sync `using`
for disposal when you can ignore the status.

Both factories return `exactIdentity` alongside numeric `identity`. Compare the
bigint receipt. Editing either cannot change cleanup authority.

On Windows, caller-provided workspace roots and workspace leaf names reject
NTFS alternate-stream and directory-index namespace spellings before directory
creation or file access. The lower-level temp and sibling helpers apply the
same admission to supplied roots, sibling directories, and callback-selected
final paths. Prefixes and `tempFile()` filenames keep their documented
sanitization behavior; ordinary colon-bearing POSIX roots and leaf names remain
valid.

### Choosing a root

POSIX verifies the supplied root and all canonical ancestors, including for
UID 0. The root must belong to the effective user and forbid group and world
write even with sticky set. For example, root can use its own `0700` or `0755`
directory under root-owned sticky `1777` system temp. Existing permissions
stay unchanged. Missing components get `0700`. Corrections after umask use a
verified descriptor. Initial admission errors survive a simultaneous close
failure. Close errors after admission propagate.

Ancestors must belong to the effective user or root and need sticky protection
if group or world writable. The platform exceptions below apply to ancestors
only. Windows callers must supply trusted ACLs for ancestors, root and children.
Windows checks identity but neither enforces POSIX modes nor applies chmod.

### Externally isolated ancestors

Only use `trustedWritableAncestors` from trusted deployment configuration.
Exclude every untrusted writer, including same-UID tools and subprocesses,
from renaming or recreating the ancestry throughout use and cleanup. Private
modes, a dedicated volume and bounded cleanup cannot prevent redirected I/O.

```ts
await withTempWorkspace({
  rootDir: "/sandbox/private-temp",
  prefix: "job-",
  // Deployment isolation excludes every untrusted writer for the workspace lifetime.
  trustedWritableAncestors: ["/sandbox"],
}, async (workspace) => {
  await workspace.writeText("result.txt", "done");
});
```

Entries must be existing, normalized, canonical absolute paths; symlink aliases
are rejected. Matching is exact, not recursive or by prefix. The list is copied
at admission, and omitted or empty lists keep the default policy. All four
workspace helpers accept the option; it does not configure other fs-safe APIs.

Only the ancestor write-bit check changes. Ownership, directory type, identity,
Windows ACL requirements and private root and child rules still apply.
The first actual bypass emits `FS_SAFE_TRUSTED_WRITABLE_ANCESTOR` once per
process without paths. The warning proves neither isolation nor final admission.
See the [tested Linux configuration](temp-isolation-reference.md).

### Platform and identity checks

On Android only (`process.platform === "android"`), ancestors may also be owned
by Android's OS system identity, AID_SYSTEM (UID 1000). The system is trusted like
root; this does not trust arbitrary foreign UIDs or stop the walk at `HOME` or
`PREFIX`. Mode/sticky checks still apply, with one Android group-write exception:
an ancestor's group may write when both owner and group are AID_SYSTEM and the
caller belongs to neither that effective nor supplementary group, or when both
are the calling app's private Android UID/GID (app ID 10000–19999, including
multi-user UID offsets). Android reserves those groups for the system or the
same app identity. Unknown group membership fails closed for system-owned
group-writable ancestors. World-write still needs sticky protection.

On Linux, non-identity UID and GID maps can admit ancestors with both unmapped
overflow IDs, including sticky host temp under systemd `PrivateUsers`. This
trusts unmapped host owners who can rename children. It does not establish
root ownership. Mapped foreign owners still fail. Admission and replay recheck
both maps and mapped-owner exclusions. Without evidence the normal policy
applies. The first use emits `FS_SAFE_UNMAPPED_TEMP_ANCESTOR` without paths.

Existing root aliases are canonicalized. Creation rechecks ancestry and parent
after probing, then verifies child name and no-follow descriptor, type, owner,
private bits and complete mode before registering cleanup. Linux and macOS
accept numeric identity only when exact. Malformed or mismatched observations
fail closed. Mode correction uses the descriptor. Unverified children remain.

Sync creation on Linux, Android and macOS can try up to 64 exclusive random
names for nondefault owner-rwx modes without special bits or group/world write.
Async creation can also try 64 exclusive names relative to a readable retained
parent when the binding supports it. Otherwise it uses `mkdtemp` at `0700`,
as does ordinary sync creation. Collisions are never adopted or deleted.
Umask and inherited ACLs can affect initial permissions. POSIX mode alone
cannot establish ACL privacy. Node's pathname creation calls cannot atomically
return a descriptor. Exclude hostile peers before the first observation too.

### Cleanup guarantees

Manual, disposal and exit cleanup share one owner, registered before store
construction. Even a store failure leaves exit cleanup available. Earlier
failures close retained descriptors. Later binding or mode changes cannot
revoke retained authority. If cleanup-parent admission and close both fail,
creation throws `AggregateError` without fallback or another close.

Cleanup moves the verified workspace to a fresh
`.fs-safe-workspace-cleanup-<uuid>` sibling and checks it again. It never
recurses through the public name. On a collision, uncertain rename, changed
parent, quarantine mismatch, mount crossing or detected substitution, leave
remaining artifacts alone until you exclude competing writers and verify
ownership. Cleanup does not restore the public name.

Compatible cleanup works without native support. Its JavaScript fallback
can race a same-privilege peer replacing the quarantine after verification.
On Windows it removes junctions and directory links as leaves. Even async
workspaces can do a bounded synchronous empty-directory removal. Timestamps
cannot establish emptiness or ownership.

Bounded cleanup requires native no-replace quarantine, owned-tree removal
and a readable retained parent before child creation or callback entry.
On Linux a runtime probe must allow `openat2` with `RESOLVE_NO_XDEV`.
POSIX requires owner read and search in final `dirMode`. Compatible mode
falls back if these are missing, even if you restore permissions later.
Search-only descriptors prove identity but cannot support traversal.
Required mode then refuses and leaves any unregistered child for recovery.

Bounded cleanup checks the parent and public workspace identity, quarantines
the direct child without replacement, and verifies the quarantine against the
retained workspace descriptor. It binds every enumerated child to its native
identity before opening it, rejects mount crossings, and traverses descendants
only through opened directory handles; symlinks/reparse entries are removed as
leaves and never traversed. Windows marks the exact opened objects for deletion by handle.

POSIX has no unlink-by-fd or expected-inode unlink for directory entries. After
the final identity check, each `unlinkat` can still be raced; the possible side
effect is bounded to one substituted non-directory leaf or one empty directory
entry per raced syscall. A substituted nonempty directory is never recursively
traversed and is preserved as `"indeterminate"`, but a leaf replacement removed
in that irreducible final gap cannot be distinguished after the syscall.

## Advanced temp primitives

Import these lower-level helpers from `@openclaw/fs-safe/advanced`. Prefer the
stable workspace API when you need a long-lived interface.

### `tempFile`

```ts
import { tempFile } from "@openclaw/fs-safe/advanced";

const target = await tempFile({ fileName: "report.pdf", prefix: "render-" });
try {
  await render(target.path);
  await fs.copyFile(target.path, "/srv/workspace/reports/today.pdf");
} finally {
  await target.cleanup();
}
```

| Option | Default | Behavior |
| --- | --- | --- |
| `prefix` | Required | Sanitized directory prefix. |
| `rootDir` | Secure root with prefix `fs-safe` | Supply an existing parent. |
| `fileName` | `download.bin` | Sets `path`. Use `file(name)` for another name in `dir`. |
| `cleanupSafety` | `"compatible"` | `"require-bounded"` applies workspace ancestry and cleanup checks. |
| `onCleanupError` | Suppress operational cleanup errors | Reports thrown operational errors only. An identity mismatch or uncertain outcome can silently leave artifacts. Use `tempWorkspace` for a cleanup receipt. |

`tempFile()` and its `file()` method preserve safe Unicode filenames, including
CJK text, accents, and emoji. They select a basename, replace unsafe punctuation,
whitespace, and control characters, and protect Windows device names. Overlong
names are shortened to 255 UTF-8 bytes as written and under NFC/NFD, preserving
the extension when possible. The separate safe-path-segment identifier helpers
remain ASCII-only.

On Windows, `tempFile()` and `withTempFile()` support temporary directory paths
longer than `MAX_PATH` in both cleanup modes without exposing extended-length
path prefixes to callers. Bounded cleanup retains its existing root
canonicalization. Path admission, identity checks, and cleanup requirements
still apply.

Compatible cleanup never probes native support. It checks directory identity
and preserves observed replacements, but a swap just before recursive removal
can redirect traversal, including at process exit. Windows treats junctions
and directory symlinks, even dangling ones, as leaves.

If evaluating the initial filename fails in compatible mode, construction
rejects with that error after attempting to remove the directory. If removal
cannot be confirmed, the directory stays registered for process-exit cleanup.

The bounded mode requires an existing supplied root and applies the same
trusted-ancestry admission as private temp workspaces. On POSIX it finalizes
the new directory to `0o700` through its retained descriptor; Windows keeps
identity checks without treating POSIX modes as ACL privacy. Unverified
creation artifacts are preserved for caller-directed recovery.

Required mode probes before creation and throws `helper-unavailable` for
missing support. Manual, scoped, disposal and exit cleanup share the
[bounded workspace rules](#cleanup-guarantees), including the POSIX unlink race.

### `withTempFile`

Same shape with auto-cleanup:

```ts
import { withTempFile } from "@openclaw/fs-safe/advanced";

await withTempFile({ fileName: "out.zip", prefix: "pack-" }, async (filePath) => {
  await pack(filePath);
  await uploadAndForget(filePath);
});
```

## Sibling temp writes

Use `writeSiblingTempFile` when the producer chooses a name in the same
directory. Choose `writeViaSiblingTempPath` for a concrete scratch path and a
Root-checked copy to a known target. For direct replacement see [atomic](atomic.md).

| `writeSiblingTempFile` option | Default | Effect |
| --- | --- | --- |
| `dir`, `writeTemp`, `resolveFinalPath` | Required | Finish and close output before returning a result. Resolve a distinct direct child. |
| `tempPrefix` | `.fs-safe-stream` | Prefix for the random sibling. |
| `dirMode`, `chmodDir` | `0o700`, true | Use `"preserve"` to leave existing permissions alone. |
| `mode` | Producer mode | Best-effort file chmod, including explicit zero. |
| `syncTempFile`, `syncParentDir` | Both false | Sync before rename and request parent sync afterwards, independently. |
| `allowDrvfsRenameRecovery` | False | Read the [DrvFS limits](atomic.md#drvfs-hidden-rename-recovery) before opting in. |
| `producerIsolation` | Direct sibling | `"private-directory"` owns the scratch directory before the producer runs. |

### `writeSiblingTempFile`

```ts
import { writeSiblingTempFile } from "@openclaw/fs-safe/advanced";

const result = await writeSiblingTempFile<string>({
  dir: "/srv/workspace",
  mode: 0o600,
  writeTemp: async (tempPath) => {
    await fs.writeFile(tempPath, JSON.stringify(state));
    return "state.json";
  },
  resolveFinalPath: (fileName) => path.join("/srv/workspace", fileName),
});
// result.filePath, result.result (returned by writeTemp)
```

By default, `writeSiblingTempFile` chooses a random, initially absent sibling
name in `dir` and calls `writeTemp()`. After the callback succeeds, it validates the produced
regular file before taking ownership: symlinks, directories, other non-regular
files, hardlinks, and changes between the pre-open pathname, opened descriptor,
and current pathname are rejected. The callback must finish and close its
writer before returning. Its return value is preserved as `result`.

Each option is read once before directory creation starts, including both
callbacks, the temp prefix, isolation, directory and file modes, and sync flags.
Later changes to the options object do not change the in-flight operation.
`writeTemp` and `resolveFinalPath` retain their shared internal staging object
as the callback receiver.

Generated temp filenames suffix Windows reserved-device basenames on every
platform. Before either an ordinary or isolated producer runs, the completed staging
name must be a nonempty, non-dot path component with no POSIX or Windows
separator, C0/C1 control, Windows-invalid punctuation or stream colon. Windows
reserved devices and trailing-dot/space aliases are rejected on every host.
The helper joins that validated component to the guarded or owned directory and
verifies that the result is a direct child. An invalid completion rejects with
`invalid-path` without calling the producer or its pre-write hook.

A single descriptor pins the file through mode changes, sync, rename and
verification. Without file sync the helper can publish closed read-only output.
No path-based chmod, byte read or reopen follows. Final-path writes serialize
within this process. The name and descriptor must match exactly with one link
before and after rename. A late failure leaves the published file.
File sync propagates errors except `EPERM`. Parent sync is best effort.
Success cannot establish crash durability.

Without producer isolation, cleanup only unlinks an admitted file while the
parent, pathname identity, and single-link regular-file checks still agree.
Observed substitutes are preserved,
including during process-exit cleanup. Operational cleanup failures retain an
identity-bound exit retry. If the callback throws or admission fails, no file
has been adopted: even a regular partial file is left for caller-directed
recovery. The helper never recursively removes a sibling temp file path.

Set `producerIsolation: "private-directory"` in `WriteSiblingTempFileOptions`
when the producer can leave partial output before throwing. The callback then
receives an initially absent file path inside a private child workspace under
`dir`, on the same filesystem as the final target. fs-safe captures directory
cleanup ownership before invoking the callback. A callback exception triggers
owned workspace cleanup, including partial output, subject to directory
identity checks and I/O failures. The callback must still finish and close its
writer before returning.

### Isolated handoff

The native path uses no-replace `Root.move`. Native-off uses an exclusive
hardlink, checks the two-link transition and removes the private name.
An escaping link gives `path-alias`. Without either handoff expect
`helper-unavailable`. Parent and workspace identities must still match.

On Windows the fallback requests write-only access first, then read-only
or read/write if refused. It pins the sibling before releasing the private
name. If legacy deletion clears readonly, restoration and mode and identity
verification must succeed before publication.

On POSIX, admission uses no-follow and nonblocking open flags, so a FIFO swap
does not block the helper. Windows retains Node's guarded pathname-open behavior
because Node has no portable no-follow flag there; metadata is checked before
and after opening, and unknown Windows identities fail closed after one bounded
re-inspection without reopening. Compatible Windows cleanup also preserves a
child whose identity remains unknown; if producer admission and cleanup both
fail, the existing `AggregateError` retains both failures. These helpers remain available with native
mode `off`; they do not acquire the native-required retained-directory contract
of [`stageFileInDirectory`](staged-file.md).

Both strategies have a final race between checking a name and renaming or
unlinking it. A moved parent can strand output. An open file's bytes can
change. Use cooperative locking or OS isolation. Isolated producers and
`writeViaSiblingTempPath` use compatible `tempFile` cleanup with the same
recursive removal race. Neither offers bounded cleanup, stronger permissions
or extra crash durability.

By default the helper attempts to set `dir` to `dirMode` (default `0o700`)
through the shared verified POSIX directory-descriptor helper. Only the actual
descriptor chmod error is tolerated, preserving the historical best-effort
directory-mode behavior. Directory lstat, open, type, identity, and close errors
still propagate; there is no pathname chmod fallback. Windows only passes the
directory mode to `mkdir`. Pass
`chmodDir: false` when an existing staging/output directory mode must be preserved.

Prefer `dirMode: "preserve"` to keep the existing parent verified without any
chmod and finalize every directory created by the operation at `0o700` on POSIX.
This explicit policy also applies with `chmodDir: false`. Concurrent mkdir
winners are verified as existing directories. Windows uses mkdir's default
handling.

### `writeViaSiblingTempPath`

```ts
import { writeViaSiblingTempPath } from "@openclaw/fs-safe/advanced";

await writeViaSiblingTempPath({
  rootDir: "/srv/workspace",
  targetPath: "/srv/workspace/state.json",
  writeTemp: async (tempPath) => {
    await fs.writeFile(tempPath, JSON.stringify(state));
  },
});
```

The root, target, callback, fallback filename, and temp prefix are read once
before setup. Later changes to the parameters do not affect the in-flight
operation; `writeTemp` retains the original parameters object as its receiver.

The callback staging component is capped at 255 bytes as written and under NFC and NFD by
shortening only an overlong embedded destination tail, while preserving an
extension when possible. Short callback paths and the final target stay
unchanged. An unusable target basename causes `fallbackFileName` to pass through
the same basename, character, reserved-device, and length sanitization before it
is embedded; if neither candidate is usable, the fixed tail `file` is used. The
completed component is then checked as a direct child before test hooks or the
producer run. This workspace owns its contents, unlike the unadmitted sibling
pathname above.

## Secure temp root

`resolveSecureTempRoot` tries `preferredDir` before the system temp fallback.
Changing `TMPDIR` affects only the fallback. Set `skipPreferredOnWindows: true`
to bypass a preference on Windows. Supply `fallbackPrefix` as one portable
path segment. Invalid values throw.

```ts
import { resolveSecureTempRoot } from "@openclaw/fs-safe/temp";

const tempRoot = resolveSecureTempRoot({ fallbackPrefix: "my-app" });
// e.g. /tmp/my-app-501
```

Consumers that only need this resolver can use the narrow package subpath:

```ts
import {
  resolveSecureTempRoot,
  type ResolveSecureTempRootOptions,
  type SecureTempRootDescriptorAdapter,
} from "@openclaw/fs-safe/secure-temp-root";
```

This entry excludes the temp workspace and store implementations from the
module graph, keeping the import closure small for browser-aware builds that
shim or exclude Node built-ins. The resolver remains a Node filesystem API; the
narrow entry does not make it runnable in a browser.

### Resolver errors and permissions

`warn` defaults to `console.warn` with `warningPrefix` set to `"[fs-safe]"`.
`unsafeFallbackLabel` customizes error text.

When `process.getuid()` is available, the fallback is
`<tmpdir>/<fallbackPrefix>-<uid>`. Without a UID (including Windows), it is
`<tmpdir>/<fallbackPrefix>`; no username is appended. The helper never returns
the shared `os.tmpdir()` directory itself. It requires the selected path to be
a writable, non-symlink directory and, when UID/mode facts are available,
owned by the current user without group/world write bits. It creates or repairs
the fallback to mode `0o700` where mode bits apply. If it cannot establish that
state, it throws an ordinary `Error`; there is no native mode or
`helper-unavailable` branch on this API.

Existing secure directories retain the one-`lstat`/access fast path, with no
descriptor open or chmod. On POSIX, a directory created by this call is instead
finalized through a pinned descriptor and must finish at exactly `0o700`, even
when a privileged caller can access its initial restrictive mode. A concurrent
recursive-`mkdir` winner is inspected as an untrusted existing directory.
Broad-mode repair also uses a pinned descriptor; there is no pathname chmod.

Repair and finalization require a known nonnegative safe-integer UID and exact
bigint device, inode, owner, mode, and directory-type facts. Device and inode
identities accept Node's signed 64-bit stat representation, including negative
values down to `-(1n << 63n)`; inode zero remains invalid. Previously supported
nonnegative device and positive inode adapter values remain supported without
an upper cap. Values are compared exactly as received: signed and unsigned
encodings of the same bits are not treated as equal. They open with
`O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`, verify the descriptor and
current directory entry against the initial receipt before `fchmod`, then
verify identity, permissions, and write/search access again before closing.
Trailing separators are stripped only for entry inspection, preserving filesystem
roots and symlink-sensitive `..` components. Unknown, numeric, or malformed
identity facts cannot authorize a mutation. A failed chmod is tolerated only for
the existing `EPERM`/`EACCES`/`ENOENT` cases when the same exact pinned directory
has concurrently become safe and accessible; it emits no repair warning.

There is no search-only descriptor or `/proc` fallback. A newly created `000`
directory that cannot be opened read-only is left in place; the resolver tries
the secure fallback or throws. Actual Windows uses directory-type and access
checks and performs no POSIX chmod, regardless of an injected `platform` value.
Failures keep the ordinary `Error` contract; available underlying repair and
close failures are retained in `cause`, including paired errors.

### Resolver adapters

`ResolveSecureTempRootOptions` accepts platform, UID, temp directory and
filesystem hooks (`platform`, `getuid`, `tmpdir`, `accessSync`, `lstatSync`,
`mkdirSync` and `descriptor`).

The optional descriptor adapter is a complete authority bundle:

```ts
type SecureTempRootDescriptorAdapter = {
  lstatSync(path: string, options: { bigint: true }): Pick<import("node:fs").BigIntStats,
    "dev" | "ino" | "uid" | "mode" | "isDirectory" | "isSymbolicLink">;
  fstatSync(fd: number, options: { bigint: true }): ReturnType<SecureTempRootDescriptorAdapter["lstatSync"]>;
  openSync(path: string, flags: number): number;
  fchmodSync(fd: number, mode: number): void;
  closeSync(fd: number): void;
  constants: { O_RDONLY: number; O_DIRECTORY: number; O_NOFOLLOW: number; O_NONBLOCK: number };
};
```

Options, adapter functions, and flags are captured synchronously before callbacks.
On POSIX a complete bundle supplies exact admission and repair observations,
taking precedence over the legacy `lstatSync` hook. Partial bundles or unavailable
flags make repair/finalization unavailable. Injecting `lstatSync`, `accessSync`,
or `mkdirSync` disables the default host descriptor bundle. Injected observations
also require an explicit `mkdirSync` for creation; supplying a descriptor bundle
likewise never implicitly authorizes host mkdir. A custom mkdir requires the
complete descriptor bundle for POSIX finalization.

These checks bind chmod to the admitted object and reject observed replacements;
the returned path is not a retained capability. Pathname access and identity
checks remain separate syscalls, and another process can replace the path after
the final check. Applications still need a trusted namespace or OS isolation
when other processes can mutate it.
