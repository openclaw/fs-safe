# File store

Use `fileStore` for files with portable keys under one directory. Use
[jsonStore](json-store.md) for one absolute JSON path or [Root](root.md)
for moves, listing and appends.

```ts
import { fileStore } from "@openclaw/fs-safe/store";

const cache = fileStore({
  rootDir: "./cache",
  dirMode: "preserve",
  maxBytes: 1024 * 1024,
});
await cache.writeJson("runs/latest.json", { done: true });
const latest = await cache.readJson("runs/latest.json");
```

## Factory options

| `FileStoreOptions` option | Default | Purpose |
|---|---|---|
| `rootDir` | Required | Store directory. |
| `allowDrvfsRenameRecovery` | `false` | Enables [verified DrvFS recovery](atomic.md#drvfs-hidden-rename-recovery) for supported writes. |
| `private` | `false` | Use the secret-file atomic path. |
| `mode` / `dirMode` | `0o600` / `0o700` | File and parent-directory modes; non-private stores also accept `dirMode: "preserve"`. |
| `maxBytes` | Unset | Store read/write byte limit. |
| `durable` | `true` | Request file and parent directory sync where the writer and platform support them. |

Use `FileStoreWriteOptions` to set `mode`, `dirMode`, `maxBytes`, `durable` and
`allowDrvfsRenameRecovery` per write. Omitted or undefined caps and durability keep store
settings. Caps accept nonnegative safe integers (zero allows only empty input)
or `Infinity` to disable.

With no configured limit, buffered async reads and private `writeStream` and
`copyIn` use 16 MiB. Sync reads, buffered writes, and non-private streams and
copies have no default byte cap. Set a finite `maxBytes` for untrusted input.
As with [Root.open](reading.md#fs-open-rel-options), the caller limits reads
through the handle returned by `open()`.

## Errors and recovery

| Failure | Response |
| --- | --- |
| `invalid-path` | Check key spelling and directory mode policy. |
| `too-large` | Check the encoded size or stream budget. |
| `not-found` | Check the root too. `IfExists` reads return `null` on absence, indistinguishable from JSON null. |
| `not-file`, `hardlink`, `symlink` | Check entry type and link policy. Operational `read-failed` retains the Node error in `cause`. |
| `path-mismatch`, `permission-unverified` | Verify current identity and permissions. A failed write can leave a published file. |

## Portable keys

All keyed methods, including sync calls, `path` and `json` construction, require
exact spelling. No trimming, normalization or conversion happens.

- Keys are nonempty NFC Unicode strings without surrounding whitespace or NUL.
- Segments are separated by a single forward slash. Empty segments, repeated or
  trailing slashes, and complete `.` or `..` segments are rejected, including
  `./b`, `a/./b`, and `a/../b`.
- Every backslash is rejected on every platform, including a literal POSIX
  `a\b` filename. POSIX and Windows absolute, rooted, UNC, and extended paths
  are rejected.
- Windows drive-relative segments such as `C:name` or `C:` are rejected
  anywhere in a key, including `a/C:name`.
- On Windows, every other colon is rejected too, preventing a key from naming
  an NTFS alternate stream or directory-index alias. POSIX keeps accepting
  ordinary colon-bearing segments that are not drive-relative spellings.
- No segment may end in an ASCII dot or space.

Violations report `invalid-path` when key validation is reached. Ordinary nested
keys, NFC Unicode such as `café/日本語.txt`, `.hidden`, `a..b`, and internal spaces
such as `internal space/a b.txt` are accepted. On POSIX, colons elsewhere, such
as the timestamp in `logs/2026-08-02T10:30:00Z.log`, remain lexically valid;
Windows rejects that spelling as stream syntax.

Keys such as `~` and `~/state.json` name literal entries inside the store; they
do not expand the user's home directory. Reads, writes, removal, and pruning
all use that literal identity. The `Root` returned by `root()` retains its own
home-expansion behavior.

Validation retains each method's operation order. Async reads, `exists`, and
`remove` open the root first: if the root is missing, strict methods report
`not-found` and `readTextIfExists` / `readJsonIfExists` return `null`, even for an
invalid key. With an existing root, those same invalid keys report `invalid-path`.
Private `copyIn` checks and reads its source before validating the destination
key, and `writeJson` serializes its value before validating the key. Key rejection
therefore does not imply that no filesystem access or serialization occurred.

## Reads

`path(key)` returns an in-store absolute name. Writes also return absolute paths.
Async `read`, `readBytes`, `readText`, `readJson` and `open` use a fresh
Root with hardlinks rejected by default. Results match the Root methods. Use `store.root()`
for a fresh handle with broader filesystem spelling rules. `exists` and `remove`
delegate to Root. Removal of a nonempty directory gives `not-empty`.

## Private mode

Use `fileStore({ private: true })` for credentials, auth profiles, tokens, and
other private state. It keeps the same `FileStore` shape and mode defaults above.
Async writes use the secret-file atomic path, refusing symlink parent components
and re-asserting file mode after rename. Existing directories must already have
the requested mode; async writes reject unsuitable permissions rather than
repairing them. New-directory initialization requires guarded descriptor
authority and can fail closed under restrictive platform/umask combinations;
see the [secret-directory policy](secret-file.md#parameters).

Private locked JSON mutations prepare directories before sidecar acquisition
and bind the lock to the admitted parent identity. Lock normalization is
read-only: a deleted or replaced parent is rejected, not recreated. The writer
revalidates directory admission afterward. Reads never create directories and
retain the shared [read semantics](#reads).

Use `fileStoreSync` for synchronous startup. It has no stream or copy methods.
Its POSIX directory repair rules differ from async private writes.

## Writes

`write` accepts text or bytes. `writeText` writes text and `writeJson` pretty
prints with a trailing newline unless `trailingNewline: false`. Use `json<T>`
for [typed JSON updates](json-store.md) with optional sidecar locking.
It adds `readOr`, `readRequired`, `update` and `updateOr` and inherits store policies. A JSON handle's `durable` overrides store
durability for `write`, `update` and `updateOr`.

`writeStream` buffers private input for secret-file publication. Other streams
stage to disk before Root import. `copyIn` accepts an absolute regular file
source and refuses symlinks. Both use the same durability precedence.

Sibling staging keeps replacement atomic. On Windows a sync write can succeed
even if the filesystem cannot flush the parent directory.
`durable: false` skips file and parent
sync without changing modes or checks. Reserve it for reconstructible data.

Writes capture byte limits, modes, and durability before asynchronous work or
stream consumption. JSON writes capture those fields and the trailing-newline
setting before serialization. Later mutation cannot change those captured values.
Accessors run on the original options object. Ordinary writes retain content
conversion and byte-limit validation before reading modes and durability.
The legacy non-private stream `tempPrefix` accessor still runs after staging;
it does not control the publication policy.

Non-private stores accept `dirMode: "preserve"` at construction or per write,
including streams, copies, and JSON writes. Verified existing root and parent
directories are never chmoded; each exclusively created directory finishes at
`0o700` on POSIX, including intermediate directories. Concurrent mkdir winners
are verified and preserved. The same policy applies when pruning creates a
missing store root. On Windows this uses mkdir's default handling.
Required-native stores retain handle-relative parent creation and finalize only
directories reported as exclusively created through their retained descriptors.
The TypeScript backend uses the guarded root walk with the same mode policy.
Private stores reject `"preserve"` with `FsSafeError("invalid-path")`, including
per-write overrides: their explicit permission policy must remain numeric.

### Synchronous verification

Synchronous writes retain their original write-only descriptor through rename
and publication checks, using exact bigint file identities. When Windows cannot
report a pathname's identity, verification reopens the name only to compare its
descriptor with the retained writer; it never reads file contents. A substituted
file is rejected even if its bytes match, and a post-publication failure leaves
the published entry intact for caller-owned recovery. Ordinary write-only and
mode-000 outputs do not require a readable descriptor when pathname metadata is
available.

If a synchronous write operation and its final temp-descriptor close both fail,
the store reports them in operation-then-close order in an `AggregateError`.
This ordering and the original JavaScript thrown value are preserved even when
that value is `undefined` or otherwise falsy. An unsuccessful best-effort temp
unlink remains registered for identity-checked process-exit cleanup; it does not
prevent the close attempt or replace either reportable failure.

If an opaque pathname cannot be reopened because of an ACL denial or sharing
restriction, the synchronous writer intentionally rejects with `path-mismatch`:
its exact publication identity cannot be verified. There is no equal-content
fallback. The published entry remains present, so callers must inspect or
recover that outcome instead of assuming the write did not occur.

Synchronous directory creation retains exact bigint receipts for the store root
and every parent component. On POSIX, an existing or newly created directory
whose complete requested mode differs is reopened without following the final
name, checked against its receipt and parent chain, and finalized through that
descriptor. A concurrent root or parent replacement is rejected without
applying the mode to the replacement. Directories already at the requested mode
skip the descriptor and mode operation. Windows retains its bounded `mkdir`
mode request and identity checks without relying on directory descriptors or a
pathname `chmod`, because Node does not enforce POSIX directory modes there.

Node does not expose a portable, `fchmod`-capable search-only directory
descriptor on Linux. If a mismatched existing directory, or one created under
an owner-read-removing umask, cannot be opened for reading, the synchronous
store therefore fails closed with `permission-unverified`; it never falls back
to pathname `chmod`. On supported macOS x64/arm64 hosts it also tries an
`O_SEARCH` descriptor, so owner-searchable directories can still be repaired.
Directories with neither usable read nor search access remain fail-closed.

## `pruneExpired(options)`

Walk the store and delete files older than `options.ttlMs`:

```ts
await cache.pruneExpired({
  ttlMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  recursive: true,
  pruneEmptyDirs: true,
});
```

| `FileStorePruneOptions` field | Default | Effect |
| --- | --- | --- |
| `ttlMs` | Required | Compare against `mtimeMs`. |
| `recursive` | False | Include subdirectories. |
| `maxDepth` | Unset | Override `recursive` with an explicit depth from zero at the root. |
| `pruneEmptyDirs` | False | Remove empty directories only with recursion or explicit depth. |

Pruning skips symbolic links and tolerates individual entry failures.
A hardlink does not exempt an expired regular file from pruning.

Pruning rechecks that a selected entry is still a regular file and still expired
immediately before guarded removal. Fresh replacements and in-place timestamp
refreshes are preserved; replacements that are themselves expired remain
eligible. This does not require read permission. The existing best-effort
external-process race window after dispatch still applies.

Empty-directory pruning likewise rechecks that the selected entry is still a
directory immediately before guarded removal. File and symlink replacements
are preserved, and a directory that becomes nonempty is left in place.
