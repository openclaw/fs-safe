# Directory walking

Use `Root.walk` for untrusted paths or incremental results. Use `walkDirectory`
or `walkDirectorySync` only for inventory under a trusted path. All three walk
depth first.

```ts
import { root } from "@openclaw/fs-safe";

const capability = await root(process.cwd());
for await (const entry of capability.walk("", {
  symlinkPolicy: "skip",
  order: "filesystem",
  maxEntries: 10_000,
  limitBehavior: "throw",
})) {
  console.log(entry.relativePath, entry.kind);
}
```

## Options

| Option | Root | Standalone |
| --- | --- | --- |
| `maxEntries` | Unlimited. Counts examined names before filtering. | Same. |
| `maxDepth` | Unlimited. Starting directory at depth zero. Attempted descent beyond it hits the limit. | Unlimited. Direct children at depth one. Stops descent at the chosen depth. |
| Links | Required `symlinkPolicy` of `"skip"`, `"include"` or `"follow-within-root"`. | `symlinks` defaults to `"skip"`. Also accepts `"include"` or unrestricted `"follow"`. |
| `order` | `"sorted"`. Choose `"filesystem"` for wide directories. | Filesystem order. |
| Filtering | Optional `entryFilter`. Default include. | `include` and `descend` default true. |
| `limitBehavior` | `"truncate"` or `"throw"`. | Check `truncated`. |
| `onDirectoryError` | `"throw"` or `"skip-and-report"`. | Check `failedDirs`. |
| `signal` | Optional cancellation. | Unavailable. |

Invalid budgets throw `RangeError`. Supply nonnegative safe integers or omit.
Invalid policies throw `TypeError`. Never infer deletion from an incomplete
scan. For standalone scans check **both** `truncated` and `failedDirs` before pruning.

## Root-bounded async iteration

Each result has `relativePath`, `kind` and `size`. By default a limit yields one
`truncated` marker and ends the walk. `"throw"` gives `too-large` instead.
Directory errors normally reject. With `"skip-and-report"` the iterator yields
`{ kind: "directory-error", relativePath, size: 0, error }` and continues with
siblings. This includes identity failures after an awaited filter. Cancellation
and filter errors still reject.

For followed symlinks, both `kind` and `size` describe the resolved target.
With `symlinkPolicy: "include"`, links retain `kind: "symlink"` and their own
size. Targets are neither resolved nor visited; dangling and outside-root links
are included. Filters receive these entries, and links consume the same entry
budget as other names. A directory replaced by a symlink after observation
fails with `path-mismatch` before descent, or produces a `directory-error`
entry when `onDirectoryError` is `"skip-and-report"`.
The starting directory retains existing Root path resolution; include mode
controls the entries beneath that directory.

Existing skip/follow calls keep their result types without a symlink variant.
For explicitly annotated include-mode values, use `RootWalkOptions<"include">`
and `RootWalkEntry<"include">`. `RootWalkSymlinkPolicy` describes all
three policies when the policy is selected dynamically; the unparameterized
entry and options types retain their previous shapes. Use
`RootWalkOptions<RootWalkSymlinkPolicy>` for a dynamically selected policy.

The caller's starting path retains Root home shorthand: `~` and `~/dir` expand
the home directory when iteration starts and must resolve inside the Root.
Home-started walks report actual Root-relative paths, such as `home/dir/file`,
rather than `~/dir/file`. Use `./~/dir` to start at a literal `~` directory.
An alias within a home-started path is reported under its admitted canonical
target; ordinary non-home starting aliases retain their caller-supplied spelling.

Entry names remain literal filesystem data, including a directory named `~`
and its descendants. To reuse an entry path in another Root method without
home-directory expansion, prefix it with `./`, as in
`capability.open("./" + entry.relativePath)`.

### Ordering and memory

Sorted order enumerates all names per directory, even with an entry cap.
It visits the lexicographically smallest first. Without a cap, each directory's
metadata is a snapshot. With a cap, small batches stop at directories and
links and respect remaining budget. Early exit can leave unused observations.

Filesystem order is nondeterministic. It reads one entry at a time and one
lookahead name for truncation. Node may classify that name with synchronous
`lstat`. Breaking early doesn't prefetch later child metadata. Cancellation
runs between entries with yields between budgeted sorted batches. Sorting
and synchronous filesystem calls cannot be interrupted.

Handles close on completion, truncation, cancellation, error or break.
`SuppressedError` retains close failure in `error` and walk failure in
`suppressed` if both fail.

`Root.list()` always returns a complete sorted array and has no entry budget.
`Root.entries()` defaults to streaming filesystem order; its sorted mode buffers
names, and `maxEntries` caps that buffer with one lookahead before throwing
`too-large`. Watch scans use the same guarded filesystem-order stream and enforce
their examined-entry budget before metadata lookup. Every Root listing mode
rejects invalid UTF-8 names before application metadata lookup, including the
lookahead; unexamined suffixes are not validated.

Bun 1.4.2 implements `Dir` with an internal eager `readdir`, including when
`bufferSize` is one. On that runtime, these budgets bound fs-safe's admitted
names, metadata, and results, but cannot bound Bun's internal enumeration memory.
Async scans retain async directory reads there; use Node.js when the directory
width itself must not determine enumeration allocation.

### Filters and identity

Return `"include"`, `"skip"` or `"skip-subtree"` directly or in a Promise.
Only the last prunes a directory. Both skip forms omit files.

```ts
for await (const entry of capability.walk("", {
  symlinkPolicy: "skip",
  entryFilter: (entry) =>
    entry.kind === "directory" && entry.relativePath === ".git"
      ? "skip-subtree"
      : "include",
  onDirectoryError: "skip-and-report",
})) {
  if (entry.kind === "directory-error") {
    console.warn("incomplete subtree", entry.relativePath, entry.error);
    continue;
  }
  consume(entry);
}
```

Filters run serially outside metadata batches and retain the supplied options
object as their `this` receiver. Cancellation is checked after every filter
decision, including synchronous callbacks, before yielding or descending.
When an awaited filter resolves, the walk
checks cancellation and revalidates the current listing directory and Root
identities before using the decision. These checks do not refresh the entry's
captured metadata or pin a later operation.

Cancellation and iterator disposal wait for a pending filter to settle. The
walk does not race the callback against the abort signal or close its directory
while the callback is running; callbacks must settle their own work for
cancellation to finish. Callback throws and promise rejections reject the walk
through its normal cleanup path, even with `onDirectoryError: "skip-and-report"`.

Each directory passes Root admission and exact identity checks around
metadata batches or individual observations. Canonical identities stop cycles.
Large IDs and ambiguous Windows retries use bigint. Neither order can
prevent continuous replacement by a hostile peer.

## Standalone inventory

Use `AsyncWalkDirectoryOptions` with `walkDirectory` and `WalkDirectoryOptions`
with `walkDirectorySync`. Both types come from `@openclaw/fs-safe/walk`.

```ts
import { walkDirectory } from "@openclaw/fs-safe/walk";

const scan = await walkDirectory("/safe/workspace", {
  maxDepth: 3,
  maxEntries: 10_000,
  symlinks: "skip",
  include: (entry) => entry.kind === "file",
  descend: (entry) => entry.name !== ".git",
});

if (scan.truncated) {
  throw new Error("workspace scan exceeded entry budget");
}
if (scan.failedDirs.length) {
  throw new AggregateError(scan.failedDirs.map(dir => dir.error), "incomplete workspace scan");
}
```

```ts
type WalkDirectoryResult = {
  entries: WalkDirectoryEntry[];
  scannedEntryCount: number;
  truncated: boolean;
  failedDirs?: WalkDirectoryFailure[];
};

type WalkDirectoryEntry = {
  name: string;
  path: string;
  relativePath: string;
  depth: number;
  kind: "file" | "directory" | "symlink" | "other";
  dirent: import("node:fs").Dirent;
};

type WalkDirectoryFailure = {
  path: string;
  relativePath: string;
  depth: number;
  error: unknown;
};
```

`depth` starts at `1` for direct children of `rootDir`. `relativePath` is always relative to the supplied root. `scannedEntryCount` counts directory entries examined, including entries filtered out by `include`.

Each entry's `path` is absolute and retains the normalized spelling of the
supplied root, including followed directory aliases. Paths do not switch to
the canonical symlink target during descent.

Both walkers return `failedDirs`. It stays optional on `WalkDirectoryResult` for
callers that construct legacy results. A failure to resolve, open, read or close
a directory records the original thrown value in `error`. For the walk root,
`relativePath` is empty and `depth` is zero. An unreadable symlink target is
skipped without a directory failure.

The starting path can be a symlink. `"include"` reports links without descent.
Both skip and include recheck directories before descent after filter waits.
`"follow"` uses target metadata and can leave the tree. Already visited real
directories are skipped.

`include` selects results independently of `descend`. Only the async walker
awaits callbacks, serially in that order with the options as `this`. Object
and function results are awaited, including thenables. Nullish means true.
Other results use truthiness. Callback errors propagate.

With `maxEntries`, both walkers stream in filesystem order using Node.js’s
default 32-entry buffer. They read one extra entry to distinguish an exact
budget match from truncation. Node may prefetch the rest of the batch, but
filters only see entries within budget. Streams close on completion, truncation
and callback failure. Without an entry budget, each directory is read in full
before processing its entries.
