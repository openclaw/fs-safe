# Guarded filesystem observation

Use `watch` to invalidate cached data under a Root. Reload through the Root
after your application decides the file has settled. If `changes` is absent,
invalidate **every scope**.

```ts
import { root } from "@openclaw/fs-safe/root";
import { watch } from "@openclaw/fs-safe/watch";

const workspace = await root(process.cwd());
const subscription = watch(workspace, {
  mode: "auto",
  scopes: [{ path: "config.json", kind: "entry" }],
  onInvalidate({ reason, changes }) {
    console.log(reason, changes ?? "refresh all scopes");
  },
});
try {
  await subscription.ready;
  await subscription.reconcile();
} finally {
  await subscription.close();
}
```

Choose `entry` for one name or `tree` for descendants too. Prefer `auto` for
event delivery where available. Use `poll` when you cannot retain watch handles.
Require `events` only if refusal is preferable to polling.

## Budgets and lifecycle

| Option | Default / bound |
| --- | --- |
| `mode` | Required. `"auto"`, `"events"` or `"poll"`. |
| `onInvalidate` | Required synchronous callback. |
| `onHealth`, `exclude` | Optional synchronous callbacks. No exclusions by default. |
| `signal` | Optional. Abort starts close. |
| `depth` in a tree scope | 32, maximum 128. Zero observes just the entry. |
| `scopes` | Required. At most 128 literal scopes |
| `persistent` | `true`; `false` lets Node exit with the subscription still open |
| `intervalMs` | 30000 with events; 1000 with poll; minimum 20 ms |
| `pollIntervalMs` | Optional polling override; minimum 20 ms, maximum 2147483647 ms (same as `intervalMs`) |
| `fullReconcileIntervalMs` | 300000 ms (5 minutes); minimum 20 ms, maximum 2147483647 ms |
| `maxDirectories` | 4096 observed directories, including scope ancestors |
| `maxEntries` | 100000 examined entries per pass, including excluded entries |
| `maxPendingPaths` | 256; maximum 4096 |
| Reconciliation | One active pass and one coalesced pending pass; no convergence/pass budget |

Polling, including automatic fallback, uses `pollIntervalMs`, then `intervalMs`,
then 1,000 ms. A polling override leaves event reconciliation unchanged.

### Failures and shutdown

Invalid mode or missing `onInvalidate` throws `TypeError`. Invalid timer or
scope-count budgets throw `RangeError`. Missing event support can give
`helper-unavailable` with operation `watch`.

`health()` returns `starting`, `ready`, `reconciling`, `unavailable`, or `closed`,
the actual mode, observed `directories`, and optional `{ operation, code, error }`
failure. A running reconciliation reports `reconciling`, then returns to `ready`.
A Root that disappears during identity revalidation reports `path-mismatch`; its underlying filesystem error remains available as the cause.

Observation becomes `unavailable` on loss of Root authority (removed, replaced,
or inaccessible), fatal native backend/registration failures such as `watch-limit`,
deterministic size limits (`too-large`, operation `scan`), or callback contract
violations. Invalid scope admission, including symbolic parents, still rejects;
it never grants authority through a link. Transient descendant churn does not
make an admitted subscription unavailable. Callbacks may synchronously retire
the owner. Returning a thenable or a synchronous or asynchronous generator object
from `onInvalidate`, `onHealth`, or `exclude` rejects observation without advancing
generators. Application async
work remains application-owned and is not joined by the subscription.

`close()` is terminal, idempotent, and joined. Observation failures remain in
health but do not make successful retirement reject. Retirement failures do
reject, with a `SuppressedError` retaining an earlier observation failure when
both exist. No new generation or callback can be admitted after close.

Await `close()` or async disposal even after abort. Stopping abort propagation
doesn't prevent close. Nonpersistent timers and handles allow exit during
startup or scans while still delivering when other work keeps Node alive.
Subscriptions have independent lifetimes. Native shutdown retires remaining
registrations and joins the hub.

### Baselines and scope changes

`ready` resolves after one complete guarded pass, even during writes. Events
register before enumeration. Changed registration identities retry up to three
times per directory, then invalidate the subtree. Polling can detect setup
changes on the next comparison. Initial admission and each successful
`setScopes` emit one undetailed `reconcile`. Neither readiness nor reconciliation
drains OS events. Expect late setup notifications.

`reconcile()` waits for a complete pass **started after the call**. Requests
can share that future pass. Only closure or unavailable observation rejects it.
`setScopes` fences the old generation immediately and resolves after the new
baseline. Superseded calls reject with `AbortError`.

## Contract

The subpath exports `watch` and the types `WatchScope`, `WatchEntry`,
`WatchChange`, `WatchInvalidation`, `WatchFailure`, `WatchHealth`, `WatchOptions`,
and `WatchSubscription`.

An `entry` scope observes only that entry, including its identity and metadata.
A `tree` also observes descendants to its depth (default 32, maximum 128).
Depth zero observes only the entry. The empty string and `.` select the Root;
trailing separators are accepted and normalized after validation. Scopes are
literal names, never globs or home expansion. Absolute paths, traversal, NULs,
and platform namespace aliases reject. Windows scopes also reject reserved
device components and trailing dots/spaces that Win32 would silently alias. Filesystem identity determines ordinary
case/Unicode aliases; names are not compared by lowercasing.

Symlinks are observed as entries and never followed. A symbolic parent fails
admission: separately admit a caller-trusted link target if needed. Missing
entries and ordinary blocking files can become directories in later scans.
Replacing, renaming, or losing the admitted Root fails observation; it never
silently adopts a new Root. Directory entry scopes ignore child-only mtime/size
changes, but include permission-mode changes to the directory itself.

### Interpreting changes

Reasons are `event`, `reconcile` and `overflow`. Bounded `changes` contain
`{ path, type }`. Replacement, disappearance, kind changes and transient
descendant errors are structural. Same-file metadata changes can be content
changes. Structural changes take precedence and merging preserves insertion
order. No notification guarantees stable content or readability.

Native hints can invalidate entries with unchanged metadata, even after a
change and reversal. Polling can miss such changes. No mode guarantees complete
history, a transactional snapshot or real-time delivery. A transient alias may
never supply identity evidence.

Only configured names and guarded observations can appear in detail. An
unobserved hinted child can invalidate its admitted parent without exposing
the spelling. An absent non-target requires the same parent identity in both
passes to ignore it. Excluded directories are recorded without descent, including
bounded history for late deletions. Unselected and excluded hints are ignored.

Pressure merges hints into broader subtree checks up to the Root. Unrelated
folds can be ignored after alias checks. Relevant or uncertain folds cause a
full guarded comparison. A full callback queue retains a bounded batch for
retry. The 25 ms batching interval sets no deadline. Backend loss, exhausted
diff capacity or unclassifiable selected hints cause undetailed overflow,
even if excluded traffic caused kernel loss. Sustained writes cannot exhaust
a pass count.

On Linux and macOS, an undecodable child name triggers a structural hint for its
containing directory. If that directory's children are selected by a tree scope
with remaining depth, a guarded scan fails closed with `invalid-path` while the
name remains present. An undecodable sibling beside an ancestor or missing-scope
anchor is ignored: it cannot match a validated literal scope component. Raw or
lossily decoded names are never published or used for child I/O. Windows already
fails closed by reconciling after an undecodable UTF-16 notification.

Linux nameless self-events (including directory chmod, rename and deletion) retain
structural detail for the watched directory. Self-events for the Root itself,
kernel queue overflow and malformed transport buffers still lose detail.

## Transport and mode

| Platform/runtime | `auto` | Event transport / limitation |
| --- | --- | --- |
| Node.js on Linux with addon | `events` | One shared Rust thread and inotify instance; a nonrecursive watch per distinct directory inode. |
| Node.js on macOS with addon | `events` | Entry scopes use descriptor-bound kqueue watches; tree scopes share one FSEvents stream per subscription. Pathname activity after a swap remains advisory. |
| Node.js on Windows with addon | `events` | One recursive ReadDirectoryChangesW Root handle per subscription on the shared IOCP hub; the open handle prevents ordinary renames of the Root's ancestors. |
| Bun / other unsupported runtimes | `poll` | TSFN lifetime and shutdown have not been qualified; `events` rejects. |
| Missing/disabled addon | `poll` | `events` rejects with `FsSafeError("helper-unavailable")`. |

`poll` skips the event hub but scans can still use the binding. Native
`require` also refuses unavailable event support in `auto`. Events use
independent periodic reconciliation.

Linux discards queued events for watches retired by fs-safe, including their
`IN_IGNORED` echoes, without invalidating unrelated subscriptions. A genuinely
unknown descriptor or kernel queue overflow still invalidates every subscription.

Windows may briefly report `EPERM` from `realpath` while an unrelated directory
is being deleted. Hint admission retries that observation at most twice before
reporting uncertainty; it never ignores persistent failures or relaxes the
identity checks on selected paths.

If macOS cannot create or start an FSEvents stream during initial admission,
`auto` falls back to guarded polling. This includes the system-wide stream
ceiling: FSEvents does not expose a distinct capacity error. Explicit `events`
and native `require` mode reject with `helper-unavailable` instead. Exclusion
configuration failures remain fatal, and a stream failure after readiness
does not silently change the subscription's mode.

### Linux

Registration precedes enumeration. Linux opens beneath the Root, verifies
exact identity and procfs, then registers through `/proc/self/fd/N/.`.
The watch retains the inode after descriptor close. Reconciliation refreshes
changed registrations. Exhausted capacity gives `watch-limit`. Pending queues
are bounded per owner and the last removal joins the shared thread.

### macOS

Entry watches retain the parent and present entry or nearest admitted ancestor.
Missing targets can wake on sibling traffic. Present targets use their own
descriptor for replacement, attribute and content changes. Siblings and deep
unselected activity don't wake an entry-only subscription. No-follow,
nonblocking opens observe links themselves without stalling on FIFOs.
Every identity must match. Health counts up to two descriptors per scope.
Exhaustion gives `EMFILE`. Removal closes descriptors before returning.

Trees at every depth use 30 ms FSEvents latency, up to 128 distinct selected
anchors (nearest admitted ancestors for missing paths) and up to eight shallow
nonoverlapping native exclusions. A guarded pass covers stream handover.
Even shallow trees can receive deep traffic and lose events. Outside hints
never become detail. Drops, wraparound, root changes, unmounts and Root hints
trigger full reconciliation. Removal stops and releases the stream synchronously.

### Windows

A single identity-checked recursive handle per subscription permits renames
below the Root but blocks ordinary ancestor renames even with delete sharing.
Other open file handles can block descendant renames too. Use bounded retries.
Buffers are 1 MiB locally and 64 KiB for network or uncertain volumes. Zero-byte
or lost completions invalidate every scope. Close waits for pending I/O.

## Scan behavior

Node shares a worker across subscriptions with matching native policy.
The last close joins disposal. Worker startup and observation failures fail
closed. Callbacks stay with the subscription. Node yields at least every 32
names during bookkeeping. Source loaders, test hooks, Bun and Deno use
cooperative yields. Slow callbacks and individual filesystem calls cannot
be interrupted. Keep callbacks cheap.

Periodic metadata checks run without needing an event. Each check compares exact
bigint identities, mode, link count, size, mtime and ctime with the last guarded
observations. Observations less than one second old are re-listed until the
clock update window passes, because timestamp storage precision alone does not
prove update frequency. A later guarded listing must confirm each such directory
before its cached names become reusable, even if the next tick arrives after
that window. Entirely unchanged ticks retain their previous snapshot after the
final identity fence. Each probe also verifies the Root's canonical path, so
moving an ancestor above the Root cannot preserve admission using only an
unchanged inode. Unchanged directories reuse their guarded listings; changed
directories and newly discovered children are listed and verified through the
ordinary Root guards. File metadata is checked separately because in-place writes
need not change the parent directory's timestamps. Probe metadata never admits a
new name or authorizes a read. Reused directory identities and observations are
checked again after the pass to detect ancestor swaps during file probes.

Full checks run independently of event traffic, on explicit reconciliation,
scope changes, probe failures, identity uncertainty, timestamp regression or
coarse devices (millisecond or worse). One aligned timestamp alone is
insufficient. Even cached entries run `exclude` again.

Detailed hints refresh selected entries or the affected directory chain.
Proven unrelated traffic skips the scan. Namespace changes, coarse or nameless
batches, vanished or hardlinked leaves, topology changes and loss trigger full
checks. Windows native scans use short-lived handles to verify physical paths.
All routes check Root and ancestor identity. The cost of listing follows
changed directories. Metadata probes still scale with watched entries.

Content activity on a file that `exclude` still excludes skips the scan too.
Effects on other paths then wait for the next periodic check, in two cases: that
file's content decides whether they are excluded, or one file is bind-mounted at
two watched paths and only its excluded path is reported. Call `reconcile()`
after writing such a file to apply them at once. The written file's own exclusion
is checked right away. Creating, renaming, deleting or replacing an excluded
file, or writing one that has several hard links, still triggers a full check.

See [watch stress tests](testing.md#watch-stress-campaign) for transport scenarios.

## Seeded consumer-cache stress test

After `pnpm build` and `pnpm native:build`, compare a cache refreshed by
invalidations with a guarded walk and an independent model. Event mode needs
a working native binding. It never falls back to polling.

```sh
node scripts/watch-stress/model-runner.mjs --seeds 2000 --mode both --output watch-model-results.json
```

Replay a minimized failure with the saved filename and the same `--settle`
delay. For example, if event seed 7 failed with the default delay, run

```sh
node scripts/watch-stress/model-runner.mjs --replay watch-model-results.json.events-7.failure.json
```

For a transition failure, rerun the reported seed and mode with
`--seed 7 --seeds 1 --mode events --transitions`. Keep `--native-only`
if the original run tested event delivery without reconciliation.
