# File lock

Use `withFileLock` when cooperating processes update the same resource.
Every writer must use the same sidecar. Pick a finite wait and leave automatic
removal disabled unless you can prove an owner has stopped.

```ts
import { root } from "@openclaw/fs-safe";
import { withFileLock } from "@openclaw/fs-safe/file-lock";

const files = await root(process.cwd());
await withFileLock("state.json", {
  timeoutMs: 5_000,
  payload: () => ({ pid: process.pid, createdAt: new Date().toISOString() }),
}, async () => {
  await files.writeJson("state.json", { updated: Date.now() });
});
```

`withFileLock` returns the callback result and releases on success or failure.
Use `acquireFileLock` for manual lifetime and [verification](#release-handle).
Use [sync calls](#synchronous-locks) only where blocking is acceptable.
For Linux kernel leases see [write leases](platform-capabilities.md#linux-write-leases).
Stop work when `isHeld()` is false, even during a break. Handle `SIGIO` yourself.

## Acquire options

| Option | Default | Use |
| --- | --- | --- |
| `payload` | Required | Return an object for JSON serialization. Async acquisition also accepts a Promise. |
| `lockPath` | Target plus `.lock` | Agree on one path across processes. |
| `lockRoot` | None | Use an existing Root for sidecar access. |
| `timeoutMs` | Unlimited | Nonnegative milliseconds or `Infinity`. |
| `retry.retries` | Unlimited | Nonnegative safe integer. Zero tries once. |
| `retry.minTimeout`, `retry.maxTimeout` | 50, 1,000 ms | Initial delay and cap. |
| `retry.factor`, `retry.randomize` | 1, false | Exponential multiplier and optional jitter. |
| `staleMs` | 30,000 | Nonnegative milliseconds or `Infinity`. Age alone cannot authorize deletion. |
| `parsePayload` | JSON | Decode a custom record. Treat the result as unknown. |
| `shouldReclaim` | Age check | Classify a record as stale. |
| `staleRecovery` | `"fail-closed"` | [Guarded removal](#stale-recovery-guarded-remove-if-unchanged) also needs `shouldRemoveStaleLock` approval. |
| `reentrantOwner` | None | Unique string for one logical operation. |
| `compromiseCheckIntervalMs`, `onCompromised` | Off | Set both for periodic verification. |
| `managerKey` | Derived from target | Async only. Select an in-process domain. |
| `metadata` | None | Async only. Diagnostics for `heldEntries()`. |
| `retainOnExit` | False | Async only. Keep the record across exit. A nested true upgrades the shared holder. |

[Process defaults](config.md#configurefssafelocks-config) fill omitted budgets
and recovery policy. A per-call `retry` replaces the entire configured object.
Both budgets apply independently. With neither bounded a waiter can block
forever. Deadlines use monotonic time at retry boundaries. They cannot interrupt
callbacks or I/O. Stale timestamps and `heldEntries().acquiredAt` use wall time.

## Errors and recovery

| Failure | Response |
| --- | --- |
| `file_lock_timeout` | Retry or deadline exhausted, or acquisition would wait on its own callback. |
| `file_lock_stale` | Investigate the owner. Both lock errors include `lockPath` and `normalizedTargetPath`. |
| `too-large` | Keep the complete formatted UTF-8 record, newlines and token within 1 MiB. Oversize stops before creation or reclaim and does not retry serialization. |
| `path-mismatch` | Check the Root, parent, entry identity and owner bytes. Preserve uncertain files. |
| `RangeError` | Check numeric options before acquisition. Factors and delays must be finite and nonnegative. Supplied minimum cannot exceed supplied maximum. |

Payload, serialization (including `toJSON`) and parser exceptions propagate
unchanged. Replaying an earlier filesystem error cannot trigger a retry.

On Windows, a pathed `EPERM` from creating or opening the lock file can be a
short teardown race after another holder unlinks it. Both async and sync locks
retry that specific open denial at most eight times per acquisition, within the
caller's retry/deadline budget. A parent-directory denial, a callback/read/stat
failure, or exhaustion of either budget surfaces the original error; a denied
open is not converted to `file_lock_timeout`. Root-backed async creation uses
this same policy for the Windows fallback's exclusive-open denial, captured
within that individual create call. A generic `Root.create()` error or an error
replayed from an earlier call is not exclusive-open evidence. Retrying always
requires fresh exclusive creation and grants no ownership or removal authority.

## Owner-scoped reentrancy

Use the same `managerKey` for aliases of a target. Use distinct keys for
independent domains. Within a manager the canonical target arbitrates even
across different explicit lock paths. Only a fully
published holder with the same explicit `reentrantOwner` can be reused.
Release each handle. Releasing a settled reference twice is harmless. The final reference releases the sidecar.
Never share an owner constant across unrelated tasks. Other callers wait under
normal budgets. The manager never reclaims its own known live holder. Omit the owner for
ordinary calls. `jsonStore` does so and queues mutations by canonical path.

Pending acquisitions exclude reentry during payload, serialization, delayed
options and stale checks. A callback trying to wait on its own active ancestor
gets `file_lock_timeout`. Ancestry is captured when a child starts, even if a
nearer callback has ended. Detached work after all matching callbacks finish,
independent tasks, targets and domains use ordinary retry. Promise assimilation
stays inside this scope and does not read a stateful payload `then` again outside.

Each unguarded attempt evaluates and serializes the payload before charging a
completed foreign holder against retries. It checks the holder before delayed
options or sidecar I/O. Async retries observe bytes and parse once per such
attempt for the same sidecar. They never open a foreign holder's alternate
sidecar. Other callback accessors are captured once. Backoff releases pending
admission. Update all loaded copies and restart before relying on this
arbitration across versions.

Asynchronous acquisition snapshots `targetPath`, an explicit `lockPath`, and
`lockRoot` before its first asynchronous operation. Cwd-dependent path spellings
are resolved using Node's platform path-resolution rules at that point, and the
resulting absolute paths remain fixed through retries, stale recovery,
verification, and release even if the process later changes its working
directory. An explicit, fully qualified `lockPath` retains its caller-supplied
spelling; current-drive-rooted and drive-relative Windows paths are resolved at
the snapshot boundary. The snapshot adds no normalization beyond what is
required to remove that cwd or current-drive dependency.

On Windows, both the target and an explicitly supplied `lockPath` reject NTFS
alternate-stream and directory-index namespace spellings before parent creation,
in-process reentrant lookup, or sidecar access. Rooted drive paths retain their
normal meaning, and ordinary colon-bearing POSIX paths remain valid.

## Release handle

```ts
type FileLockHandle = {
  lockPath: string;
  normalizedTargetPath: string;
  verifyStillHeld: () => Promise<boolean>;
  release: () => Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};
```

`verifyStillHeld()` compares the current sidecar with the ownership snapshot
captured at acquisition. Set `compromiseCheckIntervalMs` together with
`onCompromised` for a cheap periodic check; the callback fires once after the
sidecar no longer matches or after a verification I/O failure. This is
detection, not revocation of work already in progress. Asynchronous checks are
serialized, so a slow verification never overlaps the next timer tick.

Ownership-only checks compare serialized bytes, tokens, and file identities
without decoding an unused default JSON payload. Stale-policy reads still
decode the payload. Explicit `parsePayload` callbacks keep their existing
verification and asynchronous-cleanup calls, receivers, and errors;
synchronous release continues without invoking a custom parser.

The compromise-check interval is validated before payload evaluation or
filesystem acquisition. Omit it or pass `0` to disable monitoring; enabled
intervals must be finite and between 1 and 2,147,483,647 milliseconds. Values
outside that range are rejected instead of being clamped by Node.js to an
unexpectedly tight polling loop.

Release reports I/O failures. Raw and JavaScript fallback handles can retry
`release()` or `manager.drain()`. Retained native Root locks settle once and
close their handles even on failure. Recover failed deletion yourself.
They report `path-mismatch` for changed identity or owner bytes, even a
replacement inode containing identical bytes.

If both callback and release fail, `SuppressedError.error` holds the release
failure and `suppressed` holds the callback failure. Failed async acquisition
cleanup also puts cleanup first. Node versions lacking the constructor get
the same error name and fields.

### Ownership evidence

Leave JSON trailing whitespace intact. It carries a random token that preserves
the parsed payload. Only the creator has in-memory release authority.
Raw and fallback release require the regular pathname, matching token and
exact bytes. They tolerate known descriptor and path ID differences on
filesystems like VirtioFS. Older tokenless records require identity and bytes.
A token is public and cannot prevent hostile replacement.

Raw observations use bigint. Rounded legacy numbers cannot authorize deletion.
Windows exit cleanup skips unknown or zero device or inode on either pathname
observation or the descriptor. Changed pathname identity prevents deletion.

## Publication and crash safety

Async and sync, raw and Root-backed locks stage and sync a private sibling
before no-replace rename or hardlink. Only one contender can publish.
Root contenders retry a matching two-link stage without reading or reclaiming
it. Ordinary hardlink policy still applies to other Root reads. Acquisition
removes the staging link before success.

A process crash leaves either no final lock or a complete record with these
two mechanisms. Async staging flushes off the main thread. After publication
the parent flush and any exclusive-create fallback file flush run synchronously.
Unavailable directory reads or syncs make persistence best effort. Other I/O
errors and revoked mutation authority fail acquisition. Power-loss behavior
depends on the filesystem and device.

On macOS with the native binding, the staging file and parent directory use ordered writes (`F_BARRIERFSYNC`). The record precedes publication on disk, but acquisition does not wait for the drive cache to drain. Power loss also ends the owner. Unsupported barriers fall back to a full flush and then ordinary `fsync`. The exclusive-create fallback keeps its full file flush.

### Exclusive-create fallback

Without native no-replace rename, recognized hardlink refusals allow `O_EXCL`
creation at the final name, including FUSE, exFAT, SMB and Android/Termux.
Detected Linux and native macOS NFS take this route before linking to avoid
hidden open-file links. Probe failure or absent macOS detection keeps ordinary
publication. Real permission, Root policy and identity failures still propagate.
Raw JavaScript requests `0600` subject to umask and never chmods by path.

Exclusive creation preserves exclusion but a crash can leave an empty or
partial record visible. Unwritten bytes stay NUL-padded through the token.
Empty or padded records bypass custom parsers. Malformed default JSON also
remains contention. `shouldReclaim` sees `null` for unverifiable records.
False waits and true reports `file_lock_stale`. Neither permits deletion.
Recover offline only after excluding every writer.

### Abandoned stages

Acquisition scans at most 64 entries for its target and host namespace
`.fs-safe-lock-<namespace>-<pid>-<random>.tmp`. A second link on the final
record can trigger a longer search for one exact matching stage. Cleanup
requires a verified regular file, a confirmed absent local PID and Root
approval where applicable. Live or reused PIDs and uncertain identities stay.
Cleanup removes only the stage link, never the final record. Exclude owners
on all hosts before manual recovery.

## Root-backed locks

Supply `lockRoot` to control creation, reads, verification and reclaim.
The sidecar must resolve inside that Root.

Async Root-backed acquisition normalizes the target's parent without creating
it, checking the retained Root before and after normalization. A deleted or
replaced Root fails before payload execution or held-entry reuse. Missing lock
subdirectories are still created through `Root.create`, never by target-key
normalization. The target is an arbitration key and may be outside the Root
when an explicit in-root `lockPath` is supplied; normalization does not follow a
target-leaf symlink. Non-Root acquisition retains its existing parent-creation
behavior.

### Release after a directory move

With the maintained native helper, asynchronous acquisition retains cleanup
authority over only the sidecar it created: an identity-checked parent descriptor
and file descriptor on POSIX, or a shared-delete parent directory handle on Windows
(local NTFS). `release()` and process-exit cleanup verify the original named
entry's exact identity, regular-file type, single link, and complete owner record
through those retained handles. They then use guarded descriptor-relative removal
or Windows disposition-delete, without resolving the Root again. Cleanup therefore
works after the Root moves, is replaced, or its parent becomes a symlink. A foreign
entry at either the original Root path or the retained sidecar name is preserved.
The retained handles close on success, mismatch, failed acquisition, and exit
(including `retainOnExit`, which closes handles without deleting).
If retention itself fails after creation, rollback checks the original identity
and owner bytes through the creator's still-open descriptors before removing the
claim. A changed entry is preserved and both the retention and cleanup errors are
reported; cleanup never falls back to token-only deletion of a replacement.
Retention duplicates the already-admitted parent authority instead of walking
its pathname again or requiring extra access to its ancestors.
Windows opens the named file through the retained parent only for settlement,
with delete access and sharing; keeping a file handle open would prevent ordinary
directory relocation. Retained cleanup compares the owner bytes directly and does
not invoke `parsePayload`; verification and stale-policy reads still do.
Windows permits renaming that retained parent itself, but refuses renaming an
ancestor containing the open directory handle, even with delete sharing and no
data access. Such a refused move leaves the Root and lock in place; release or
exit cleanup closes the pin so the ancestor can then move. POSIX also supports
cleanup after a successful ancestor move or symlink swap.

`verifyStillHeld()` retains its Root-based semantics and can still reject a moved
Root even though `release()` can remove its own sidecar. This creation-specific
cleanup receipt does not authorize other Root operations or stale reclamation;
those continue to enforce current confinement and mutation policy. As with the
sidecar protocol generally, the POSIX final identity check and unlink are not an
atomic compare-and-delete against an uncooperative process racing the same name.

When native retention is unavailable or explicitly disabled, release keeps the
existing Root-based fail-closed behavior; a moved Root can leave a sidecar requiring
application-owned recovery. Use the matching maintained native package to obtain
relocation-safe cleanup. Synchronous Root locks keep their existing Root authority.
Identity-conditioned removal remains the only release and reclaim deletion path.
Root mutation refusals during stale removal propagate unchanged, including
`null`, `undefined`, and errors carrying `ENOENT`; they do not become missing-sidecar retries.

### Contention during turnover

Stale age uses the observed record, never a later pathname lookup.
A matched descriptor must prove unlink (`nlink === 0`) before a waiter can
discard a failed snapshot, including Windows `EPERM` or `EBADF`. A change
between sampling and open requires distinct known regular identities and
descriptor reinspection. Neither observation can show multiple links.
The successor payload is never adopted. A changed recovery probe requires
single-link regular evidence and an exact distinct replacement if present.

Each refusal to use an observation rechecks Root and canonical ancestry,
costs retry budget and requires fresh exclusive creation. Only evidence from
the failed operation counts. Unknown IDs, moved but linked matched files,
redirected ancestors and generic errors fail closed. This confers no release,
reclaim or held authority. Ordinary Root checks stay strict.

Post-create checks compare reopened bytes and token. Never register a detected
unlinked record or adopt a replacement. Cleanup uses the original creation
receipt. Raw and sync acquisitions retain descriptor, read and pathname checks.

## Stale policy: `shouldReclaim`

By default, age must exceed `staleMs`. A valid `createdAt` string wins even
under clock skew. Otherwise the policy uses the captured modification time.
A custom callback replaces this test. Validate the unknown payload before
reading its fields. The callback receives `lockPath`,
`normalizedTargetPath`, `payload`, `staleMs`, `nowMs` and `heldByThisProcess`
(this manager holds the lock). Returning true classifies the lock as stale.

This example assumes a shared PID namespace. It reports an invalid PID as
`file_lock_stale` for inspection. Neither bad data nor age proves exit.
Never use this callback as removal approval. PID reuse can delay recovery
and `EPERM` never proves exit.

```ts
import { kill } from "node:process";
import { acquireFileLock } from "@openclaw/fs-safe/file-lock";

const handle = await acquireFileLock(targetPath, {
  staleMs: 60_000,
  staleRecovery: "fail-closed",
  payload: () => ({ pid: process.pid }),
  shouldReclaim: ({ payload }) => {
    if (!payload || typeof payload !== "object" || !("pid" in payload)) return true;
    const pid = payload.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return true;
    try {
      kill(pid, 0);
      return false;                     // process still alive — keep waiting
    } catch (error) {
      return error !== null && typeof error === "object" &&
        "code" in error && error.code === "ESRCH"; // only a missing process is stale
    }
  },
});
```

Once acquisition succeeds, release the handle even if the protected work fails.

```ts
try {
  await work();
} finally {
  await handle.release();
}
```

## Stale recovery: guarded `remove-if-unchanged`

The default `staleRecovery: "fail-closed"` never removes third-party sidecars. Use `staleRecovery: "remove-if-unchanged"` only when your app has a reliable owner-liveness policy and can prove a stale owner cannot still be writing.

The reclaimer reserves `<lockPath>.reclaim` exclusively. Async Root-backed
locks use a regular file. Raw locks and synchronous Root locks use a
directory. Cooperating acquirers wait while either guard exists.

`shouldRemoveStaleLock` must approve the observed owner. The reclaimer checks
the snapshot again before unlinking. Missing or refused approval fails closed,
and a changed record requires fresh admission. If a crash leaves a guard,
recover it offline only after excluding all competing acquirers and proving
the attempt has stopped.

Locks coordinate cooperating writers. A hostile peer can still race pathname
operations. On network filesystems, coordination depends on the server's
exclusive creation, publication, and visibility guarantees.

Approval receives both paths, raw text and parsed payload. Async decisions
can return promises. Root file guards follow mutation policy and verify
token and bytes after waits and after the last parser call. Parsers can run
before guard admission. Their errors win over concurrent guard changes.
The attempt owns its guard through settlement, outside exit cleanup. It
removes through the Root only. Interruption or revoked authority can leave it.
Reset preserves pending guards. Let the original attempt finish before retry.

## Ownership and process exit

Prefer explicit release in `finally`. Once all users have stopped,
`manager.drain()` attempts forced release of held entries and suppresses
individual failures. Use `release()` when you must observe errors. Natural
`beforeExit` tries async Root cleanup. Synchronous exit covers retained native
sidecars, raw locks and raw reclaim guards. `process.exit()` skips async
cleanup. Changed records, failed cleanup, crashes and signals can leave locks.
Cleanup doesn't keep retrying unless another acquisition rearms it.
`retainOnExit` exempts both handlers while still closing retained handles.

Handlers are shared across package copies. The first successful registration
wins. Synchronous listener reentry fails closed and registration errors permit
retry. Managers lacking guard state do not block later domains. Older handlers
that cannot honor retention cause `helper-unavailable`. Restart with updated
copies. Reset stops monitoring forgotten holders, including in-flight callbacks.

To check exit cleanup across package versions after building, run
`pnpm test test/sidecar-lock-process-exit.test.ts --maxWorkers=2`.

## Synchronous locks

`acquireFileLockSync` and `withFileLockSync` share one process-wide sync
domain. Contention blocks the calling thread, with sleep capped at the remaining
deadline. Supply synchronous callbacks. Thenable stale or removal decisions
throw `TypeError` before deletion. Explicit verification propagates I/O errors.
Periodic checks report loss once instead.

Windows synchronous lock parents use the same canonical path spelling as
`root()`, including short-name expansion. With `lockRoot`, a failed parent
canonicalization or an out-of-root parent still rejects. Missing-path observations from snapshot
`lstat`/`open`, and identity-mismatched snapshots, consume the normal retry and
deadline budget. Errors from descriptor reads/stats or parsing are not treated
as missing snapshots, even when their code is `ENOENT`. Held verification,
release, and reclaim do not retry open denials.

Synchronous `lockRoot` is an authority boundary, not only a containment hint.
It requires a genuine `Root` returned by the same loaded package copy; a
structural/custom Root lookalike or a handle constructed by another installed
copy fails with `helper-unavailable` before any remaining acquisition option or
nested retry getter, payload evaluation, or filesystem effects. After reading
`lockRoot` once, the genuine Root and its policies are snapshotted before those
getters run. Construct `lockRoot` through the same import instance that provides
the synchronous lock function. The acquirer retains the original Root context,
exact root, parent, and file identities, and the Root's entry-time read, hardlink,
mutation-symlink, `denyMutations`, and `assertBeforeMutation` policies. Those
receipts remain authoritative through same-owner reuse, compromise checks,
reclaim, explicit release, and process-exit cleanup. If the Root, an admitted
parent, or the owned entry changes, cleanup leaves the ambiguous path in place.
Root-backed synchronous records and their exit handler use a separate versioned
global domain; legacy raw-lock handlers and legacy package copies cannot adopt or
pathname-delete those records. Root and raw acquisitions never share a
reentrant reference, even when their owner strings match.

Root-backed target normalization does not create parents. An explicit in-root
`lockPath` in a separate directory can leave the target parent absent. Creating
the default adjacent sidecar can create that parent. Missing sidecar parents
are created one component at a time under Root policy. Returned paths use
admitted canonical spelling. Raw synchronous acquisition creates missing
target parents even with a separate lock path.

Windows Root-backed target keys use native existing-ancestor canonicalization,
so long and short spellings of the same target parent share an arbitration key.
Sidecar admission applies both the retained mutation policy and read/final-link
policy before payload evaluation; a dangling final sidecar link is rejected
without creating its target.

Failed synchronous acquisition attempts close the created descriptor once even
if its metadata cannot be read. Cleanup leaves the sidecar in place without an
exact descriptor identity. A metadata-capture failure does not replace the
acquisition error; if close or identity-checked removal also fails, the
`SuppressedError.error` is the acquisition error and `suppressed` is the cleanup
error.

## Long-lived managers

Most callers should use `acquireFileLock()` or `withFileLock()`. Use `createFileLockManager(key)` only when a long-lived service needs diagnostics or lifecycle control over locks it currently holds:

```ts
const locks = createFileLockManager("session-writes");
const handle = await locks.acquire(sessionPath, {
  staleMs: 60_000,
  payload: () => ({ pid: process.pid }),
});

try {
  for (const held of locks.heldEntries()) {
    console.log(held.lockPath, held.acquiredAt);
  }
} finally {
  await handle.release();
}
await locks.drain();
```

## API

```ts
import type {
  FileLockAcquireOptions,
  FileLockHandle,
  FileLockManager,
  FileLockSyncAcquireOptions,
  FileLockSyncHandle,
} from "@openclaw/fs-safe/file-lock";

declare function acquireFileLock<TPayload extends Record<string, unknown>>(
  targetPath: string,
  options: FileLockAcquireOptions<TPayload>,
): Promise<FileLockHandle>;

declare function withFileLock<T, TPayload extends Record<string, unknown>>(
  targetPath: string,
  options: FileLockAcquireOptions<TPayload>,
  fn: () => Promise<T>,
): Promise<T>;

declare function createFileLockManager(key: string): FileLockManager;

declare function acquireFileLockSync<TPayload extends Record<string, unknown>>(targetPath: string, options: FileLockSyncAcquireOptions<TPayload>): FileLockSyncHandle;
declare function withFileLockSync<T, TPayload extends Record<string, unknown>>(targetPath: string, options: FileLockSyncAcquireOptions<TPayload>, fn: () => T): T;
```
