# Guest filesystem source

`@openclaw/fs-safe/guest` exports Python 3 source for filesystem operations in
Linux and macOS guests that do not have Node installed. The host imports a
string and passes it to its existing container, SSH, or process transport.
Importing this subpath performs no I/O and launches no process.

This is the filesystem engine extracted from OpenClaw's sandbox bridge. The
caller still owns root admission, mount selection, read-only policy, canonical
path authorization, live authority, argument framing, and process lifetime.
Use [Root](root.md) for ordinary filesystem operations in the Node process.
This source artifact is separate from the retired host-side Python worker
described in [Migrating to 0.5](migrating-to-0.5.md).

## Exports and requirements

```ts
import {
  GUEST_FILESYSTEM_PYTHON,
  GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE,
  GUEST_FILESYSTEM_READ_NOT_FOUND_EXIT_CODE,
  GUEST_FILESYSTEM_RENAME_NO_REPLACE_PYTHON,
} from "@openclaw/fs-safe/guest";
```

`GUEST_FILESYSTEM_PYTHON` is the complete single-invocation program. The two
exit constants are `17` for an exclusive-create collision and `2` for a
missing read parent or leaf after the root opens. Other nonzero statuses are
errors; stderr is diagnostic text, not a structured error protocol.

The guest needs Python 3 with `ctypes`, descriptor-relative POSIX operations,
`O_DIRECTORY`, and `O_NOFOLLOW`. Linux and macOS are the supported guest
platforms. The guest does not need fs-safe's Node package, native addon, Rust,
or WASM. Native mode configuration in the host does not configure this program.

`GUEST_FILESYSTEM_RENAME_NO_REPLACE_PYTHON` contains just the
`rename_no_replace(src_parent_fd, src_basename, dst_parent_fd, dst_basename)`
definition. OpenClaw's workspace bootstrap consumes this same fragment when
publishing a prepared workspace; exporting it avoids a second source owner.
Its embedding program must import `ctypes`, `errno`, `os`, and `sys`, admit
the descriptors and single-component names, and own cleanup and syncing.
The fragment has no argument preflight of its own.

On Linux it uses `renameat2(RENAME_NOREPLACE)`; on macOS it uses
`renameatx_np(RENAME_EXCL)`. If Linux lacks that function or reports it as
unsupported, it falls back to `link(..., follow_symlinks=False)`, verifying the
source and target against the admitted inode with exactly two links
before unlinking the source. Admission and final target verification require
one link. A successful file publication consumes the source in both paths.

For directories, a definitive Linux rejection (`EINVAL`, `ENOSYS`, `ENOTSUP`,
or `EOPNOTSUPP`) or missing `renameat2` rechecks the source identity and target
absence, then uses plain rename through the same directory descriptors. A
trailing slash enforces directory source type at the syscall. Directory rename
can replace only an **empty directory created concurrently**; non-empty
directories and non-directory targets are refused as `EEXIST`. An existing
empty directory observed by the absence check is also refused. No empty claim
directory is exposed before publishing the completed source.
An `ENOTDIR` rename failure rechecks the source before reporting a destination
collision; a detected source substitution reports `ESTALE` instead of `EEXIST`.

Identity checks and mutation remain separate, not source-name compare-and-swap.
The fallback verifies the published identity afterward. A file fallback failure
can leave both names, and post-publication failures preserve the destination
for caller reconciliation. Exclusive-create cleanup preserves changed payloads
and incomplete link pairs. The guest has no strict/require mode; host native
policy does not apply. macOS and other errors retain their fail-closed behavior.

## Invocation protocol

### Standalone guest commands

Build the standalone Linux or macOS executable from this source checkout with
`cargo build --release --locked -p fs-safe-posix --bin fs-safe-guest`.
Install the resulting `target/release/fs-safe-guest` executable in the guest.
It runs without Node.js, Python, or the native addon.

`fs-safe-guest capabilities` prints a JSON object with `protocolVersion` (1)
and `operations` (currently `["read","readdir","mkdirp","write","create","copy","remove","rename"]` on Linux and macOS). Pass
`fs-safe-guest read root parent basename [maxBytes]` as literal arguments.
The caller still owns root admission and process lifetime. A successful read
writes raw bytes to stdout. Exit 2 means the parent or leaf was missing after
opening the root. Exit 27 means the file exceeded the optional nonnegative
decimal byte limit. A missing root or another failure has a different nonzero
status. Discard stdout on every nonzero status, including when a file grew
past its limit during streaming.

Pass `fs-safe-guest readdir root directory` to list immediate entries as a JSON
array of `name`, `isDirectory`, and `isFile` fields. Entry order follows the
filesystem. Symlinks and special files have both flags set to false. The
standalone executable decodes names as UTF-8 and emits each undecodable byte
as a JSON low-surrogate escape (`\udc80` through `\udcff`). This matches
the Python guest when its filesystem encoding is UTF-8. A Python guest
configured with a different filesystem encoding can report different names.

Pass `fs-safe-guest mkdirp root directory` to create missing components with
mode 0777 subject to the process umask and sync the final directory. Success
produces no output. An empty directory argument selects the admitted root
for either command. A missing root or another directory operation failure
returns exit 1. A mkdirp failure can leave components already created.

Pass `fs-safe-guest write root parent basename mkdir` with file contents on
an open stdin. An empty pipe or an explicitly supplied `/dev/null` writes
an empty file. A closed or unreadable stdin returns an error and preserves the
destination. The Linux and macOS executable records whether fd 0 is open at
load time, before Rust can reopen missing standard descriptors. Pass `1` to
create missing parent directories or `0` to require them to exist. Write
creates a sibling staging file with mode 0600 subject to the process umask.
Once the payload is written, the guest applies the existing regular file's
mode, if any. It then syncs and closes its writing descriptor before replacement.
A second descriptor pins the staged file through publication or cleanup.
After replacement, the guest verifies the destination against the pin, closes
the pin, and syncs the parent directory.
Success produces no output. If a step after replacement fails, the diagnostic
names that step. Check the destination before retrying because the new contents
may be visible, including on filesystems that change file identity across a
rename. If the staging file cannot be identified for cleanup, the guest reports
an error and retains its name.

Use `fs-safe-guest create root parent basename mkdir` to publish a new regular
file from stdin. The parent flag and input format match `write`. Create stages
the bytes in a private directory, syncs and closes the payload, and publishes
without replacing an existing name. The new file uses mode 0600 subject to the
process umask. Exit 0 means success. Exit 17 with empty output means the
destination already exists. Create requires an open stdin even for this check.
It only reads the input when the destination is absent. Other failures return
exit 1 with a diagnostic. A directory supplied as stdin is rejected before
creating parent directories.
Create publishes a nonblocking input stream only when it reaches EOF. If a
read would block before EOF, it returns exit 1 and discards the staged bytes.
The v0.29.1 Python guest can publish the available prefix in this case.
If the payload exceeds the process file-size limit, create reports an error
and removes the partial stage.
If an error occurs after publication, check the destination before retrying.
On Linux, when the filesystem rejects the no-replace rename capability, create
checks the admitted destination's filesystem type. On 9p it rechecks the
destination and returns exit 17 if it exists. If the name is absent, create
returns exit 1 before publishing because an NFS-backed 9p mount can retain a
second link after staging cleanup. Use a destination that supports atomic no-replace
rename. Other Linux filesystems use the checked regular-file link fallback
described above.

Use `fs-safe-guest copy srcRoot srcParent srcBasename dstRoot dstParent dstBasename mkdir`
to atomically replace the destination with a completed copy of a regular file.
The source must have at most one link. Pass `1` to create missing destination
parents or `0` to require them to exist. The guest opens both roots and walks
both parents before opening the source file. If the source leaf is missing,
directories created for the destination can remain. The guest writes the payload to a mode-0600
sibling staging file subject to umask. The v0.29.1 Python helper uses the source
mode for this intermediate file. The standalone guest applies source permissions
after the complete payload arrives, syncs the file, replaces the destination,
and syncs its parent. An error before replacement leaves the
previous destination intact. After replacement, the standalone guest checks
that the published name still identifies its own staged file. If a second
writer replaces it before that check, the earlier copy returns exit 1 and
leaves the later writer's file in place. The v0.29.1 Python helper checks
only the parent sync after replacement. Inspect the destination before
retrying a reported post-replacement failure.

Use `fs-safe-guest remove root parent basename recursive force` to unlink a
leaf or remove an empty directory. Set `recursive` to `1` to also remove
nonempty trees. Final symlinks are unlinked as entries. Set `force` to `1` to
tolerate missing entries after the root and parent open. Neither flag creates
missing parents. Success returns exit 0 with empty stdout. Other failures
return exit 1. Tree removal is incremental and can leave a partially removed
tree. The admitted parent is synced after a completed removal. If an entry
disappears during forced recursion, the helper returns success immediately,
as in v0.29.1. Later siblings can remain and the final parent sync is skipped.
Callers that require an absent tree should check it after forced removal.

During recursive descent the standalone guest retains and checks directory
identities and stays on the same mount at each directory open. Linux requires
`openat2` with `RESOLVE_NO_XDEV`; an unavailable or denied call fails the
operation. macOS compares the filesystem identifiers of the parent and opened
child directories. The v0.29.1 Python helper can descend into nested mounts.
The caller still owns admission of the root and parent above the entry.

Use `fs-safe-guest rename srcRoot srcParent srcBasename dstRoot dstParent dstBasename mkdir`
to move or replace an entry. Set `mkdir` to `1` to create missing destination
parents. A same-filesystem rename preserves the entry itself and syncs the
destination and source parents. A successful command exits 0 with empty stdout.

Only a cross-device rename error starts the copy-and-remove fallback. It
stages a complete regular file, symlink or directory at the destination before
replacing the destination. Regular files must have a single link and retain
their source mode. A set-user-ID or set-group-ID file requires a stage with
the same owner and group. If ownership differs or the filesystem clears the
requested bits, the standalone move fails before publication. The v0.29.1
Python helper offers no corresponding ownership check. Symlinks retain their
literal link text. Copied directories retain the source mode subject to the
guest umask. A read-only directory is
staged under the destination parent and restored to its effective mode before
the final rename. The helper never changes source permissions to obtain access.

The standalone fallback applies the same mount boundary as recursive removal
when opening source directories and regular files. It refuses a fallback whose
source and destination already identify the same entry. Directory copying
also refuses to descend into the move's own staging directory. These checks
precede publication. The fallback records source identities before copying and
checks them before removing the source, including top-level regular files and
symlinks. The v0.29.1 Python helper applies its manifest
checks to directory moves and can traverse nested mounts. The standalone guest
syncs the published destination parent before removing the source, then syncs
the source parent. If the destination sync fails, the source remains. The
Python helper starts source cleanup before syncing either parent. A directory
move does not sync every directory in the copied tree or provide a recursive
crash transaction. Inspect both paths after a reported post-publication failure.

### Python source program

Pass the source through `python3 -c` and arguments as literal argv elements.
Do not concatenate untrusted values into a shell command. Transport adapters
that require a shell must apply their existing quoting rules to every element.
The following example uses an already admitted guest root and parent path:

```ts
import { spawnSync } from "node:child_process";
import { GUEST_FILESYSTEM_PYTHON } from "@openclaw/fs-safe/guest";

const result = spawnSync("python3", [
  "-c", GUEST_FILESYSTEM_PYTHON,
  "write", "/srv/admitted-workspace", "notes", "today.txt", "1",
], { input: Buffer.from("hello\n"), timeout: 10_000 });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(result.stderr.toString());
```

All frames below start at `sys.argv[1]`. `root` is an admitted guest directory;
`parent` and `directory` are paths relative to that root. An empty relative
path selects the root itself. Flags are strings: `"1"` enables and `"0"`
disables. Do not omit required fields.

| Operation | Positional frame | Input / output |
|---|---|---|
| Read | `read root parent basename [maxBytes]` | Raw bytes on stdout; optional nonnegative integer byte limit. |
| Write | `write root parent basename mkdir` | Raw stdin; atomically replaces a file entry. |
| Create | `create root parent basename mkdir` | Raw stdin; exclusively publishes a completed file. |
| Copy | `copy srcRoot srcParent srcBasename dstRoot dstParent dstBasename mkdir` | Regular-file copy, atomically replaces destination. |
| Rename | `rename srcRoot srcParent srcBasename dstRoot dstParent dstBasename mkdir` | Rename with cross-device copy/delete fallback. |
| Remove | `remove root parent basename recursive force` | Removes the leaf, or recursively removes its tree. |
| Make directories | `mkdirp root directory` | Creates missing relative directory components. |
| List directory | `readdir root directory` | JSON array of `{ name, isDirectory, isFile }`; both kind fields are false for symlinks and special entries; no sorting guarantee. |

The complete program rejects empty, `.`, `..`, slash-containing, and NUL
basenames before opening roots or creating parents. Both leaf operands of copy
and rename are checked. Backslashes, colons, quotes, and newlines remain legal
POSIX basename characters. Relative directory traversal rejects `..`; empty
and `.` components are skipped. Supply admitted relative paths, not arbitrary
absolute paths whose spelling happens to pass that component walk.

## Boundary and operation behavior

The supplied root spelling is trusted. Opening it does not prove the root is
the mount or inode previously authorized by the caller. Basename syntax checks
are not authorization. Callers must admit their roots and paths, preserve
read-only shadows and live authority, and run the program inside the intended
OS isolation boundary.

Parent traversal and operation bodies use directory descriptors. Reads and
copies refuse final symlinks, hardlinked files, and nonregular files. Bounded
reads check both admitted size and consumed bytes; a growing file can produce
partial stdout before rejection. Consumers must discard read output when the
exit status indicates failure. Removal unlinks a final symlink without
following it; rename moves symlink entries. Write and copy replace destination
entries, including symlinks, without following them. A force removal tolerates
a missing leaf but does not suppress failure to open its parent.

Write preserves an existing regular file's mode and otherwise creates private
files. Copy and cross-device file moves preserve the admitted source descriptor's mode. Exclusive create publishes a mode-0600
file from a private staging directory. Staging names retain the `.openclaw-*`
prefixes and use short random suffixes independent of the destination basename,
so legal names near the filesystem's component limit also work for writes and
cross-device moves.

Cross-device symlink moves create the new link in a private destination-side
staging directory before atomically replacing the destination. Link creation or
publication failure preserves the existing destination and source link; ordinary
failure cleanup removes the staging directory.

Cross-device directory moves build a copy manifest and check it during source
cleanup. Directory creation keeps the source mode subject to the guest's umask;
mode `000` is not replaced with a default. A top-level mode-000 directory uses
owner-only staging until publication, then restores zero through its retained
descriptor. Reading a mode-000 source still requires sufficient OS privileges;
the guest does not change source permissions to gain access. A permission error
after publication preserves the source and published copy for reconciliation.
Source changes can leave the published destination and some or all
of the source. The Python guest unlinks regular-file and symlink sources
after publication without applying the directory manifest's identity checks.
The standalone guest checks the identities of all three source kinds before
removal. Directory cleanup has check-to-unlink race windows.
These mechanics do not promise content integrity against same-UID peers.

## Failure, cancellation, and budgets

Nonzero exit is not proof that nothing was published. A post-publication
identity or sync failure, or cross-device source-cleanup failure, can leave a
destination. The caller owns reconciliation and retry policy; do not assume
it is safe to remove that destination or replay a mutation blindly.

Ordinary Python failures run `finally` cleanup. There is no cancellation frame
or signal handler. Process death closes descriptors, but forced termination
can leave staging names. The transport owns termination, waiting for children
to settle, and any application-specific recovery.

Read byte limits are optional. Copy, write, recursive removal, directory
listing, and cross-device tree moves have no byte, entry, or depth budget in
this protocol. Recursive traversal and listing collect entries eagerly.
Use caller-owned isolation and resource limits appropriate to the operation.
The existing fsync sequence is preserved; this is not a recursive transaction,
rollback facility, or a stronger durability guarantee than the underlying
filesystem provides.
