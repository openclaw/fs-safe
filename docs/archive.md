# Archive extraction

Use `extractArchive` to unpack ZIP or TAR into an existing, trusted directory.
Each file publishes separately. Use an empty scratch directory if you cannot
accept partial results.

```ts
import { extractArchive } from "@openclaw/fs-safe/archive";

await extractArchive({
  archivePath: "/srv/uploads/plugin.zip",
  destDir: "/srv/staging/plugin",
  timeoutMs: 15_000,
  limits: { maxEntries: 1_000, maxExtractedBytes: 64 * 1024 * 1024 },
});
```

| Task | Function |
| --- | --- |
| Read one regular file into a Buffer | [readArchiveEntry](#readarchiveentry) with a byte cap |
| List accepted plain or gzipped TAR members | [inspectTarArchive](#inspecttararchive) |
| Identify a format by suffix | [resolveArchiveKind](#resolvearchivekind) |
| Publish a whole directory after extraction | [replaceDirectoryAtomic](atomic.md#replacedirectoryatomic) after checking its two-rename limits |

## `extractArchive`

| Option | Default | Effect |
| --- | --- | --- |
| `archivePath`, `destDir` | Required | Absolute regular file and existing destination directory. |
| `timeoutMs` | Required | Positive finite elapsed milliseconds. Zero, negative and nonfinite values disable the deadline. |
| `kind` | Infer by suffix | Set for extensionless inputs. Unrecognized suffixes without an explicit kind throw. |
| `stripComponents` | 0 | Drop leading components after validation. |
| `entryFilter` | No filter | Return `"extract"` or `"skip"` for each eligible member. |
| `onFiltered` | `"reject-archive"` | Choose `"skip-entry"` to allow omissions. |
| `entryModes` | `"clamp"` | Choose `"preserve"` to keep archived rwx bits. |
| `entryUmask` | 0 | Remove bits from final modes, including existing destination subdirectories. |
| `durable` | False | Request [file and directory sync](#durability). |
| `limits` | Below | Override individual budgets. |
| `tarGzip`, `logger` | Unused | The type accepts both, including an `ArchiveLogger`. Extraction detects gzip from bytes and emits no logger callbacks. |

### Limits

Finite nonnegative values round down. Zero stays zero. Negative and nonfinite
values select defaults.

| `ArchiveExtractLimits` field | Default | Counts | Exported constant |
| --- | --- | --- | --- |
| `maxArchiveBytes` | 256 MiB | Original input | `DEFAULT_MAX_ARCHIVE_BYTES_ZIP` |
| `maxEntries` | 50,000 | All logical entries, even stripped or filtered ones | `DEFAULT_MAX_ENTRIES` |
| `maxExtractedBytes` | 512 MiB | Total accepted payload after stripping and filtering | `DEFAULT_MAX_EXTRACTED_BYTES` |
| `maxEntryBytes` | 256 MiB | One accepted payload | `DEFAULT_MAX_ENTRY_BYTES` |
| `maxMetaEntryBytes` | 1 MiB | One PAX or GNU metadata body before buffering | `DEFAULT_MAX_META_ENTRY_BYTES` |
| `maxEntryPathComponents` | 256 | Output depth after stripping, before parent creation | `DEFAULT_MAX_ENTRY_PATH_COMPONENTS` |

TAR also limits the full decoded stream and manifest, including omitted
members. See [raw TAR framing](#raw-tar-framing).

### Errors and recovery

Invalid `entryUmask` (integer outside `0..0o777` or noninteger) or `onFiltered`
throws `RangeError` before extraction. A timeout throws `Error`.
`ArchiveFormatError` covers corrupt headers or payload framing.
An error during merge can leave files in place. Check current state before retry.

Entry policy failures throw `ArchiveSecurityError`. Its entry-related codes
are `"entry-path"`, `"entry-link"`, and `"entry-filtered"`; destination-race
codes remain `"destination-not-directory"`, `"destination-symlink"`, and
`"destination-symlink-traversal"`.

Branch on `ArchiveLimitError.code` using `ARCHIVE_LIMIT_ERROR_CODE`.

| Constant | Code |
|---|---|
| `ARCHIVE_SIZE_EXCEEDS_LIMIT` | `archive-size-exceeds-limit` |
| `ENTRY_COUNT_EXCEEDS_LIMIT` | `archive-entry-count-exceeds-limit` |
| `EXTRACTED_SIZE_EXCEEDS_LIMIT` | `archive-extracted-size-exceeds-limit` |
| `DECODED_SIZE_EXCEEDS_LIMIT` | `archive-decoded-size-exceeds-limit` |
| `ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT` | `archive-entry-extracted-size-exceeds-limit` |
| `META_ENTRY_SIZE_EXCEEDS_LIMIT` | `archive-meta-entry-size-exceeds-limit` |
| `ENTRY_PATH_COMPONENTS_EXCEEDS_LIMIT` | `archive-entry-path-components-exceeds-limit` |
| `MANIFEST_SIZE_EXCEEDS_LIMIT` | `archive-manifest-size-exceeds-limit` |

## Paths and filters

Reject `..`, absolute paths, NUL and drive-relative components like
`nested/C:secret` before normalization. Windows also rejects colon streams,
directory-index aliases on input and destination, and device components
such as `NUL` or `nul .txt` even for bounded reads. These ordinary POSIX
spellings remain valid there.

Paths use `/` in place of backslashes. Empty and dot components disappear,
including trailing separators. Case and Unicode spelling survive. A leading
`~` stays literal through publication and sync. Original and effective PAX,
GNU and ZIP Unicode paths must pass validation.

`stripComponents: 1` turns `./pkg/hello.txt` into `hello.txt`. Root-only and
fully stripped entries count but skip the filter. Before each filter call, extraction
checks that output's depth and collisions with earlier names, including
case, NFC and stripping collisions. A later entry can still reject the archive.
Keep filters free of irreversible side effects.

The filter receives `{ path, kind, size }` with `kind` of type `ArchiveEntryKind` in physical order, including numeric
ZIP names. It sees the **canonical path before stripping** and the declared
size. For example, `./pkg//state\cache/value` becomes `pkg/state/cache/value`
even when stripping `pkg`. To omit a directory, skip its children too.

```ts
await extractArchive({
  archivePath: snapshotPath,
  destDir: restoreRoot,
  timeoutMs: 30_000,
  entryFilter: ({ path: entryPath, kind }) =>
    kind === "directory" && entryPath === "state/cache"
      ? "skip"
      : entryPath.startsWith("state/cache/")
        ? "skip"
        : "extract",
  onFiltered: "skip-entry",
  limits: { maxEntries: 50_000, maxEntryPathComponents: 64 },
});
```

Fully stripped links disappear before filtering or link rejection. For entries
that survive stripping, returning `"skip"` gives `entry-filtered` unless you
select `"skip-entry"`. Accepted symlinks and hardlinks
(both reported as `"symlink"`) fail with `entry-link`. No link is followed.
Skipping cannot bypass path, entry-count or TAR decoded limits.

TAR character devices, block devices, and FIFOs are presented to the filter as
`kind: "other"`. Accepted entries of these types reject with
`ArchiveSecurityError("entry-link")`; an explicit `"skip-entry"` filter can omit
them. GNU typeflag `D` (`GNUDumpDir`) is a directory on both backends, including
its filter kind, canonical path, and directory creation policy. Its declared
body size follows the existing TAR strip/filter payload budgets; dump contents
are not restored as files.

Unsupported logical TAR records, including volume headers (`V`), Solaris ACL
records (`A`), inodes (`I`), continuations (`M`), and unrecognized typeflags,
still undergo entry counting, raw/effective path validation, stripping, depth
and output collision checks in physical order. Each remaining record reaches
`entryFilter` once with its canonical pre-strip path, `kind: "other"`, and
declared effective size. A filter skip rejects with `"entry-filtered"` unless
`onFiltered: "skip-entry"` is explicit. Accepted unsupported records are safely
omitted and do not consume output payload budgets. The shared core admits these records explicitly. GNU long names describe one such
record and are then cleared; local PAX on unsupported types and GNU sparse
`S` records retain their existing fail-closed format policy.

## Publication and failure

Inputs must remain regular through descriptor admission. POSIX opens without
following links or blocking on FIFOs. Extraction and TAR inspection privately
stage the input using up to 512 KiB of scratch buffer. Reads never exceed
the remaining budget by more than one probe byte.

Extraction captures the destination's lossless filesystem identity before any
entry filter runs and retains that capability through final publication. If a
filter or concurrent actor renames or replaces the destination, extraction
rejects with `destination-symlink-traversal` before publishing into the
replacement. This check uses bigint device and inode identities so large native
identifiers cannot compare equal after JavaScript number rounding.

### Partial results

The merge publishes each file atomically,
but completed files and directories can remain when a later copy, post-copy
check, mode application, or deadline fails. This also applies to
`mergeExtractedTreeIntoDestination()`. Guarded `Root.copyIn()` owns unpublished
stage cleanup and preserves completed publications. The archive merge never
acquires rollback authority over the current destination name. Replacing a
source path after publication rejects the merge with `path-mismatch` while
preserving the admitted bytes already published, or any later destination edit.
A failure before publication preserves a pre-existing file, and rejection does
not grant authority to delete a substituted file or alias. Failed extraction does not
restore overwritten contents. Active destination mutations and their guarded
cleanup still finish before rejection; no later destination mutation begins.
On supported native POSIX paths, each active destination ancestor uses its retained
descriptor plus fresh named-identity and physical-path observations at every guard
boundary. These checks are never cached or reduced to the deepest directory alone.
Other paths retain the full pathname checks.

Portable ZIP output is not eligible for publication until its stream closes or
the defensive `FileHandle` close succeeds. If that fallback close rejects,
`extractArchive()` propagates the error and publishes no entry from the staged
tree. Cleanup retains its best-effort `FileHandle` close; it does not transfer
the descriptor to a raw or native closer.

New directories whose finalization was never reached can retain their
private working mode after failure. Failure cleanup closes retained descriptors;
it does not run a cleanup chmod sweep or roll back the archive. The public merge
helper still derives modes from its external source tree and must be able to
read that source; it never chmods an unreadable external source to admit it.
It retains the source root and each active child directory's exact identity
through traversal and copy verification. Each source file is opened once,
admitted against that root and its earlier exact identity observation, and
copied from the admitted descriptor; public file modes use that descriptor's
ordinary permission bits. Replacing a source ancestor or leaf rejects the
merge before replacement bytes can be published. These checks do not provide
a snapshot against writes to the same source inode.
That helper retains per-copy durability and immediate postorder directory-mode
finalization; the [deferred sync pass](#durability) belongs to `extractArchive()`.

### Deadline

A monotonic deadline covers queued work and the last check before success.
Non-mutating work can time out promptly. A synchronous callback can delay
the timer and its own exception survives. No new destination mutation starts
after expiry. Active destination mutations, rollback and related syncs settle
before timeout rejection. Private staging cleanup can finish later.

Native gzip, zstd, and bzip2 readers check cancellation before refilling
compressed input and before each decoded read, including buffered output. These checks
apply to file extraction and in-memory member reads; they cannot interrupt an
already-running filesystem read or a decoder step using already-buffered input.
Portable zstd/bzip2 decoding checks cancellation between bounded codec steps and
periodically yields to the event loop, including while consuming output-free
members. An individual WASM call cannot be interrupted. Teardown joins the input,
parser, and any Node decoder streams before disposing their shared WASM state.

### Durability

Private staging never syncs. Default publication also skips syncs without
relaxing mode, identity or containment checks. With `durable: true`, files
that will be unreadable sync once through the retained writer during publication.
After a successful merge the remaining files sync once, up to eight at a time,
then directories once deepest first and the destination last. File errors
follow `Root.copyIn`. Directory I/O failures also reject subject to platform
limits.

Directory modes finalize after file sync. Restrictive directories use a
descriptor pinned before chmod. If an existing search-only directory cannot
supply one, its final mode must allow reading. No permissions are widened
for sync. For directory replacement, sync the staged tree before publishing
and affected parents afterwards. The swap alone cannot flush the tree.
Plain macOS fsync does not flush the drive cache.

### Entry modes

`entryModes` defaults to `"clamp"`: directories become `0o755`; files become
`0o644`, or `0o755` when the archived owner-execute bit is set. `"preserve"`
keeps archived read/write/execute bits. Both policies strip setuid, setgid, and
sticky bits, and neither applies archived ownership. An explicit zero mode,
including a mode containing only stripped special bits, stays zero under
`"preserve"`. Absent metadata defaults to `0o644` for files and `0o755` for
directories; ZIP UNIX creator records with zero attributes are explicit zero,
while non-UNIX ZIP records use the absent-metadata defaults.

The final mode is the policy result `& ~entryUmask`. Pass `process.umask()`
explicitly to use it. Extraction neither reads nor changes it. The destination
root and private staging modes stay unchanged. Blank TAR modes count as absent.
Octal and signed GNU binary modes within safe integer range are supported.
Malformed or unsupported modes count as zero.

Final modes remain separate from private working staging permissions: files
stay `0o600` and directories `0o700` until publication. Files receive their final
mode through the guarded copy's owned writer descriptor. Directories are pinned
before descending and finalized after their children, including empty and
restrictive directories. Explicit accepted directory modes win regardless of
archive order; implicit parents receive `0o755 & ~entryUmask`. Existing destination directories
also receive the requested final mode. They are never temporarily widened to
allow child writes; insufficient write/search access still rejects.

Directory mode changes use a retained no-follow read descriptor when possible.
On macOS x64/arm64, read-denied directories can use a retained search descriptor.
On Linux x64/arm64, the Node-only search route retains an `O_PATH` descriptor and
changes modes through its exact `/proc/self/fd/N` reference after verifying the
procfs namespace and followed identity. The descriptor stays open through the
operation and verification; original root, ancestor and named-directory checks
still apply. This route trusts host mount-namespace integrity and does not claim
atomic ancestry checks or protection against privileged mount replacement.
Readable directories do not depend on procfs. A Linux search-only directory
needing a mode change requires accessible, genuine procfs; unavailable or
untrusted authority rejects explicitly instead of silently accepting a wrong
mode. Other unsupported search-only routes also fail closed. Windows retains
its existing bounded lack of POSIX mode enforcement. Best-effort mode handling
applies only to the mode change itself: an authority or deadline check that
fails immediately before dispatch still propagates, including a custom
one-shot structural check. A check failure observed immediately after dispatch
is retained while post-dispatch authority verification and final mode inspection
settle, then propagated with its exact JavaScript value, including falsy values.

## Formats and backends

Native `auto` uses the binding when available and never retries failed
operations through WASM. `require` refuses missing support with
`helper-unavailable`. Native output uses descriptor-relative private staging.
See [platform race limits](security-model.md#containment-guarantees-by-platform).

TAR admission uses one Rust core compiled into both the native binding and a
bundled, import-free WebAssembly module. In `off`, or `auto` when the native
binding is unavailable, extraction and bounded entry reads use that module for
plain TAR, gzip, zstd, and bzip2. Zstd and bzip2 use bundled WASM builds of the
same codec implementations used by native; gzip uses Node's built-in decoder.
These TAR routes work with all optional dependencies omitted and need no
runtime interpreter, download, install script, or consumer compiler toolchain.
ZIP fallback still requires optional `jszip`.

### ZIP admission

Extraction, preflight and bounded reads check all physical central records
and local headers before decoding can merge names. Even unrelated, skipped
and stripped names must pass the case-insensitive NFC collision check.
Unsafe or duplicate paths give `entry-path`. Conflicting names, malformed
critical metadata and ambiguous framing give `ArchiveFormatError`.
Validated equivalent dots and separators are fine, but raw and Unicode names
must agree on a trailing slash or backslash. Relative `./` directories keep
that spelling in portable preflight. Absolute `/` fails.

Flagged UTF-8 and Unicode Path encoding and CRC must be valid. Duplicate
critical Unicode Path fields fail. Legacy decoding depends on backend.
Native uses CP437 even for valid UTF-8 bytes without a flag or override.
It checks Unicode Comment encoding and decoded-comment CRC even on unrelated
entries and applies sequential overrides in decoder order.

The count hint `readZipCentralDirectoryEntryCount` picks the latest valid
end record. Full admission also checks comment lengths and ambiguity.
A high-word UNIX symlink wins regardless of creator, then DOS directory bit,
exact UNIX directory type or trailing separator. Native records must match
physical index, kind, size, known path and UNIX creator mode.

JSZip entries must match physical order, names, permissions, directory metadata,
compression, sizes and CRC. Socket and block-device bits cannot discard a file
payload. Filters see declared directory and link sizes. Directory bodies never
become files. Accepted unsupported `other` entries produce no output.

Public preflight returns mutable JSZip entries with ordinary enumeration,
`/` directory keys and recognizable link bits. Extraction retains original
names and ordering. Bounded reads require the selected entry to still belong
to that archive and name. Both verify original uncompressed size and CRC even
for zero-length claims, independent of later decoder mutation.

### Compressed TAR

Each concatenated gzip member needs valid headers, body, CRC32 and ISIZE.
Only all-zero padding through physical EOF can follow the final member within
the archive budget. Another member after padding, truncation or corruption
rejects before publication or return. Decoded TAR padding rules apply separately.

Portable zstd/bzip2 decoding consumes every concatenated member through physical
EOF and verifies container integrity, including available checksums. Zstd
skippable frames are consumed without becoming TAR data. Truncated members and
trailing non-container bytes reject with `ArchiveFormatError` before filters,
publication, or selected bytes are returned. Decoded TAR EOF and byte-budget
checks still apply across member boundaries; a second TAR after EOF is not
silently ignored. The gzip-only compressed-padding policy above does not extend
to zstd/bzip2 containers.

### Raw TAR framing

Extraction and bounded reads admit the complete decoded TAR stream through the
shared Rust core. This applies to plain TAR, gzip, zstd, and bzip2 on native and
fallback paths. The native and WASM builds enforce the same framing rules:

- Every nonzero header must have a valid unsigned octal checksum, delimited
  within its field. Checksum validation precedes metadata allocation and member
  policy. Fixed name, prefix, and linkname fields require strict UTF-8 and NUL
  padding. Raw hardlink (`1`) and symlink (`2`) headers require a nonempty
  linkname; every other type, including PAX/GNU metadata, requires an empty
  linkname. This check precedes metadata handling and member/filter policy.
- Directory (`5`), hardlink (`1`), and symlink (`2`) raw headers must declare
  zero body bytes, whether or not local PAX metadata is present. Valid zero-size
  links remain subject to the existing link/filter policy.
- EOF requires two consecutive, complete 512-byte zero blocks at a header
  boundary. A header after just one zero block, a missing/partial EOF marker,
  and any nonzero bytes after EOF reject. Additional zero padding after EOF may
  have any byte length within the decoded ceiling; zero blocks inside a declared
  member body are payload.
- Headers and padded bodies must be complete. Size fields accept unsigned
  octal with ASCII-space/NUL padding or supported positive base-256 encoding;
  malformed numbers and non-padding bytes after a NUL reject. Raw sizes and
  padded sizes must fit `Number.MAX_SAFE_INTEGER`, even with PAX overrides,
  before member budgets are considered.

Framing failures use `ArchiveFormatError("archive-header-invalid")`, except
invalid UTF-8 or nonzero bytes after the first NUL in fixed name, linkname,
and USTAR prefix fields, which use `ArchiveSecurityError("entry-path")`.
Missing linknames on links and nonempty linknames on non-links still use the
format error. PAX `x` and GNU long-name/long-link `L`/`K` payloads retain their
existing support and metadata limits; the zero-body rule is not applied to all
non-regular types.
PAX sizes govern regular member framing. Native and portable execution use the
same admitted payload ranges from the private input.

Original member names and USTAR prefixes are validated even when overridden.
Non-padding bytes after a fixed path field's NUL terminator reject. The core
enforces the 255-byte component ceiling under NFC and NFD, including Hangul
expansion. Every replay drains and validates physical EOF before publication or
returning selected bytes. Unrequested, filtered, and stripped members cannot
bypass validation. Decompression remains streaming; no complete decoded archive
is retained in memory or written to a decoded spool.

Portable WASM uses 64 KiB windows and at most 256 MiB linear memory per session
including zstd or bzip2. Portable gzip chunks are at most 64 KiB. Backpressure
bounds queued chunks. Codec allocation failure rejects.

The raw meter enforces `maxEntries` before consuming each logical member's body,
including members later skipped by filtering or stripping. PAX/GNU metadata
headers do not count as members; their payloads use `maxMetaEntryBytes`.
The meter does not receive `maxEntryBytes` or `maxExtractedBytes`: those payload
budgets apply only after strip/filter acceptance, using declared effective
sizes and excluding block padding. JavaScript's entry checker and the native
accepted-plan builder retain this shared policy. Every TAR admission/parser
pass has a separate absolute decoded ceiling:
`maxExtractedBytes + maxArchiveBytes`, safely clamped to
`Number.MAX_SAFE_INTEGER` (768 MiB with defaults). It counts every admitted
decoded byte: headers, bodies, metadata, all block padding, both EOF blocks,
and zero padding after EOF. It bounds complete decoding before parser policy,
including all filtered/stripped content; cumulative metadata and zero tails
cannot bypass this bound. Exceeding this ceiling throws
`ArchiveLimitError("archive-decoded-size-exceeds-limit")`.

Both backends cap internal metadata and decoded limits at `Number.MAX_SAFE_INTEGER`
and member counts at `2^32 - 1`. Larger finite options remain valid for high-level
payload budgets. The decoded cap allows bounded read-ahead and imposes no
separate compression ratio.

`MANIFEST_SIZE_EXCEEDS_LIMIT` is an active internal TAR admission limit, shared
by JavaScript and native extraction and bounded reads. Each logical member,
including ignored, filtered, and fully stripped members, charges
`64 + 2 * UTF-8 byte length of its effective pre-strip path` before emission or
retention. PAX/GNU metadata headers do not themselves charge a member cost.
The allowance is independent of `maxArchiveBytes`: derive a per-member path
allowance of `max(256, min(maxMetaEntryBytes, max(1, maxEntryPathComponents) * 256))`,
apply the same 64-byte overhead and doubled path cost, multiply by `maxEntries`,
and cap the total at 64 MiB using saturating arithmetic. Zero and very large
public limits remain deterministic. There is no public `maxManifestBytes`
option; this charged manifest budget supplements the decoded and metadata
limits rather than bounding the complete process heap.

### Bounded local PAX support

Extraction and single-entry reads accept one nonempty local POSIX `x` header
(USTAR or GNU header format) immediately before one regular/contiguous file,
directory, symlink, or hardlink. `path`, `linkpath`, and `size` override that
member only. Effective paths still pass traversal validation before stripping,
then the output paths pass depth and collision checks. The filter receives the
canonical effective pre-strip path, followed by link policy checks. PAX never
permits link creation. Effective sizes drive framing, filters, and the existing output-byte
budgets; `maxEntries` still counts members, not their metadata headers.

Records must have exact byte lengths, ASCII keys, a final newline, and no
duplicate keys or unconsumed bytes. `path` and `linkpath` must be nonempty strict
UTF-8 without NUL. Unicode, a leading BOM, numeric-looking names, and embedded
newlines preserve their exact spelling; newlines inside a byte-counted value
are data. Windows filesystem filename restrictions still apply during creation.
Ownership names retain the existing nonempty printable-ASCII contract. Raw name,
USTAR prefix, and link fields still require strict UTF-8 and NUL padding even
when metadata overrides them. Raw link targets must be present only on links.
`size`, `uid`, and `gid`
must be canonical unsigned decimal safe integers (zero is valid; signs, leading
zeros, fractions, and exponents are not). Padded member sizes must also fit the
safe integer range. Raw and effective directory/link sizes must both be zero;
non-directory paths ending with a separator and `linkpath` on non-links are
rejected rather than allowing parser-specific type or framing changes.

The descriptive allowlist is `mtime`, `atime`, `ctime` (signed decimal seconds
with optional fractional digits, within JavaScript's Date range), `uid`, `gid`,
`uname`, and `gname`. These attributes are accepted but not restored to the
destination. `LIBARCHIVE.xattr.*` and `SCHILY.xattr.*` with nonempty ASCII
alphanumeric/dot/underscore/hyphen suffixes are also accepted as inert metadata,
never restored as extended attributes. Their values are byte-counted and may
contain NUL, non-UTF8 bytes, or newlines, including macOS provenance metadata.

Global `g`, old `X`, old GNU `N`, empty/dangling/repeated local headers, mixed
PAX/GNU extension chains, unknown keys, charset declarations, ACL extensions,
and all sparse extensions (including `GNU.sparse.*`, `SCHILY.filetype`,
`SCHILY.realsize`, and `SCHILY.size`) fail closed with
`ArchiveFormatError("archive-header-invalid")`. GNU sparse extension blocks are still
metered in 512-byte units before rejection, preserving metadata-limit errors
for excessive chains. The per-body `maxMetaEntryBytes` limit bounds PAX storage
and duplicate-key state; one local header per member prevents local metadata
chains without introducing a new limit or changing defaults.

### Bounded GNU long names and links

The shared core buffers GNU long-name `L` and long-link `K` bodies within
`maxMetaEntryBytes`. A body must contain a nonempty
UTF-8 name, with either no NUL or exactly one terminal NUL. Embedded NULs,
additional terminal NULs, bytes after a NUL, and invalid UTF-8 reject with
`ArchiveFormatError("archive-header-invalid")`. The core preserves original
archive bytes, including the optional terminator and block padding.

One logical member may have at most one `L` and one `K`, in either order.
Repeated metadata of either kind, mixed PAX/GNU chains in either direction,
and GNU metadata without a following member reject with the same format error.
Pending metadata is cleared only when its described member is admitted;
metadata records do not count toward `maxEntries`.

An `L` name undergoes raw-path validation before parser normalization, stripping,
or filtering; unsafe paths reject with `ArchiveSecurityError("entry-path")`.
The validated name remains pending until its described header arrives. An
effective name ending in `/` or `\` requires raw directory type `5` or `D`;
other types reject with `ArchiveFormatError` before filtering, preventing the
parsers from disagreeing about a member's type.
`K` validates encoding and NUL structure without authorizing link creation.
Normal link/filter policy still governs the described member. Canonical
pre-strip filter paths, decoded-stream ceilings, and physical EOF checks apply
to plain/gzip TAR and zstd/bzip2 alike.

## `inspectTarArchive`

Inspect accepted TAR members without creating an extracted tree. This operation
uses the same complete Rust/WASM admission and TypeScript extraction planner as
`extractArchive`, with zero stripping. It detects plain TAR or gzip from the
input bytes; ZIP, zstd, and bzip2 are not part of this inspection API.

```ts
import { inspectTarArchive } from "@openclaw/fs-safe/archive";

const entries = await inspectTarArchive({
  archivePath: "/srv/uploads/tree.tar.gz",
  timeoutMs: 30_000,
  limits: {
    maxArchiveBytes: 16 * 1024 * 1024,
    maxEntries: 5_000,
    maxEntryBytes: 16 * 1024 * 1024,
    maxExtractedBytes: 64 * 1024 * 1024,
  },
  entryFilter: ({ kind }) => kind === "file" || kind === "directory" ? "extract" : "skip",
  onFiltered: "reject-archive",
});
```

`InspectTarArchiveOptions` accepts `archivePath`, `timeoutMs`, `limits`,
`entryFilter`, and `onFiltered`, with the same defaults and error classes as
extraction. The result is a frozen array of frozen `InspectedTarEntry` records:
`{ path: string; kind: "file" | "directory"; size: number }`, in archive order.
`size` is the effective declared payload length. `path` is extraction's
canonical pre-strip identity: case, Unicode spelling, BOM, and embedded LF are
preserved, while separators and dot components follow the existing archive path
contract. No human-readable tar listing or escape decoding is involved.

Full framing, gzip integrity, EOF, metadata, decoded-byte, and manifest-budget
validation finishes before the caller's filter runs. The shared planner then
applies traversal, collision, depth, blocked-type, and accepted-payload limits.
A failure returns no partial result. Filter callbacks are decisions, not admission
receipts: later policy, collision, or budget checks can still reject the archive.
Only the resolved Promise/result is authorization-worthy; do not perform
irreversible actions from a filter callback.

Root-only records count toward entry limits but produce no result; PAX/GNU metadata headers are not members. Only accepted
file/directory members appear, not implicit parent directories. Unsupported
records follow extraction's omission policy unless the filter rejects them, as
in the example. AppleDouble records encoded as ordinary files are ordinary
members, not hidden metadata.

Inspection pins and privately stages its input, then cleans up that copy. It
neither creates destination paths nor tests destination permissions or platform
filename restrictions. Its result is evidence about those inspected bytes, not
an extraction capability or a promise that a later file at `archivePath` is
unchanged. Callers making authorization decisions must retain the same private
immutable archive or verify byte identity before extracting with matching
filter/limit settings. Extraction always performs its own admission and guarded
publication. Native `off`, `auto`, and `require` retain their existing selection
and availability semantics; inspection does not fall back after native failure.

## `resolveArchiveKind`

```ts
import { resolveArchiveKind, type ArchiveKind } from "@openclaw/fs-safe/archive";

const kind = resolveArchiveKind("upload.zip"); // "zip"
const tar = resolveArchiveKind("upload.tar.gz"); // "tar"
const zstd = resolveArchiveKind("upload.tar.zst"); // "tar-zstd" in auto/off; require checks native
const unknown = resolveArchiveKind("upload.bin"); // null
```

Recognizes:

- `*.zip` → `"zip"`
- `*.tar`, `*.tar.gz`, `*.tgz` → `"tar"`
- `*.tar.zst`, `*.tar.zstd`, `*.tzst` → `"tar-zstd"`
- `*.tar.bz2`, `*.tbz2`, `*.tbz` → `"tar-bzip2"`

Returns `null` for unknown extensions; check the result before calling
`extractArchive` if the filename is caller-controlled. Recognized zstd and bzip2
TAR extensions resolve in `auto` and `off` even without a native binding, using
the bundled codecs for subsequent extraction or reads. Explicit `require`
still checks native availability during suffix resolution and throws
`FsSafeError("helper-unavailable")` when the binding cannot load.

## `readArchiveEntry`

```ts
import { readArchiveEntry } from "@openclaw/fs-safe/archive";

const rawManifest = await readArchiveEntry(uploadPath, "package/manifest.json", {
  maxBytes: 64 * 1024,
});
const manifest = JSON.parse(rawManifest.toString("utf8")) as PluginManifest;
validatePluginManifest(manifest);
```

Supply `maxBytes` as a nonnegative safe integer or expect `RangeError`.
The read captures it once before opening the archive.

`readArchiveEntry(archivePath, entryPath, { maxBytes, kind? })` reads one
regular-file entry into a bounded `Buffer` without extracting a tree. It reads
the input through an identity-checked descriptor, rejects a requested link or
directory, and rejects duplicate entry names anywhere in the archive. Unrequested
links and directories do not prevent reading a regular file; no links are followed
or created. It verifies ZIP CRC and declared size,
and throws `ArchiveLimitError` if the requested entry's output exceeds
`maxBytes`. ZIP output within that cap must match the declared uncompressed
size exactly; either a shorter or longer payload throws
`ArchiveFormatError("archive-header-invalid")` before bytes are returned on
both JavaScript and native backends.
For TAR, `maxBytes` applies only to that requested entry: a larger
unrequested member remains valid within the default archive admission limits.
TAR traversal uses default entry-count, compressed-input, and metadata limits,
plus the 768 MiB decoded ceiling derived from default extracted/archive byte
limits. It does not apply payload budgets to unrequested members. ZIP
inputs retain the archive subpath's 256 MiB compressed-input ceiling.

The input stays in private memory. Compressed TAR replay validates all framing
and trailers through physical EOF. The result is independent of the archive
input and reader state. Node can pool small Buffers. Use the returned view
or respect `byteOffset` and `byteLength` when passing its backing storage.

Requested paths and effective member names use extraction's canonical pre-strip
identity: backslashes become `/`, and repeated separators and `.` components
are removed after raw-path validation. For example, `./pkg//value` and
`pkg\value` both address `pkg/value`, including supported GNU/PAX and ZIP
Unicode Path names. Case and Unicode spelling are preserved. Requests ending
in `/` or `\` still reject as non-files. Canonical duplicate members reject
before an unrelated requested entry can be returned.

## Lower-level building blocks

The archive subpath also exports the helpers `extractArchive` is built on. Most callers will not need them, but they are stable and documented:

| Function | Purpose |
|---|---|
| `withStagedArchiveDestination(opts)` | Creates a private staging dir outside the destination, calls your `run(stagingDir)`, then cleans it up. |
| `mergeExtractedTreeIntoDestination(opts)` | The merge step alone — staged tree → destination through boundary checks. |
| `prepareArchiveDestinationDir(destDir)` | Canonicalizes and asserts the destination directory. |
| `prepareArchiveOutputPath({ destinationDir, destinationRealDir, relPath, outPath, originalPath, isDirectory, deadline? })` | Validates and prepares parents for an already-resolved entry output path. |
| `loadZipArchiveWithPreflight(buffer, limits?)` | Loads a JSZip from a `Buffer` or `Uint8Array` with size/entry-count preflight before unzipping. |
| `readZipCentralDirectoryEntryCount(buffer)` | Returns the entry count from an already-loaded ZIP `Buffer` or `Uint8Array` without decoding payloads. |
| `createTarEntryPreflightChecker(opts)` | Returns a per-entry checker for use as a `tar.x` `onReadEntry` hook. |

## Path helpers

`archive-entry` exports a handful of low-level helpers for entry-path normalization:

```ts
import {
  isWindowsDrivePath,
  normalizeArchiveEntryPath,
  resolveArchiveOutputPath,
  stripArchivePath,
  validateArchiveEntryPath,
} from "@openclaw/fs-safe/archive";
```

- `validateArchiveEntryPath(raw, opts)` — throws `ArchiveSecurityError` for `..`, absolute, NUL-containing, drive-relative, or otherwise unsafe entry paths, including alternate data stream names on Windows.
- `normalizeArchiveEntryPath(raw)` — converts backslashes in the entry path to forward slashes.
- `stripArchivePath(entryPath, n)` — normalize separators, drop empty and `.` components, then strip the leading N components, returning `null` if none remain.
- `resolveArchiveOutputPath({ rootDir, relPath, originalPath, escapeLabel? })` — combines the validated relative path with the root and rejects escapes using the original archive path for diagnostics.
- `isWindowsDrivePath(value)` — detects drive-relative segments such as `C:secret` or `nested/C:secret` that should be rejected.

Validate attacker-controlled paths before calling normalization or stripping
helpers. After validation, `stripArchivePath(entryPath, 0)` returns the canonical
pre-strip identity used by extraction filters (or `null` for an empty path).
