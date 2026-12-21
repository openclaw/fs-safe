# JSON store

Use `jsonStore()` for a single private state file. Each update serializes the
read, callback, and write. Enable a [sidecar lock](#locking) when cooperating
processes share the file.

```ts
import { jsonStore } from "@openclaw/fs-safe/store";

const settings = jsonStore<{ theme: "light" | "dark"; volume: number }>({
  filePath: "/var/lib/app/settings.json",
});

const current = await settings.readOr({ theme: "dark", volume: 0.7 });
await settings.write({ ...current, volume: 1 });
await settings.updateOr({ theme: "dark", volume: 0.7 }, (prev) => ({ ...prev, theme: "light" }));
```

If you already have a store/root context, prefer binding the JSON file from that
store:

```ts
import { fileStore } from "@openclaw/fs-safe/store";

const files = fileStore({ rootDir: "/var/lib/app", private: true });
const settings = files.json<Settings>("settings.json", { lock: true });
```

## Factory: `jsonStore<T>(options)`

```ts
type JsonStoreOptions<T> = {
  filePath: string;
  allowDrvfsRenameRecovery?: boolean; // default false
  dirMode?: number | "preserve";                   // default 0o700; preserve is rejected for private stores
  mode?: number;                                   // default 0o600
  durable?: boolean;                              // default true
  trailingNewline?: boolean;                       // default true
  lock?: boolean | JsonStoreLockOptions;           // false / undefined = no lock
};

type JsonStoreLockOptions = {
  staleMs?: number;     // default 30_000
  timeoutMs?: number;   // default 30_000
  retry?: FileLockRetryOptions;
  staleRecovery?: "fail-closed" | "remove-if-unchanged";
  managerKey?: string;  // default `fs-safe.json-store:<filePath>`
};

type JsonStore<T> = {
  readonly filePath: string;
  read(): Promise<T | undefined>;
  readOr(fallback: T): Promise<T>;
  readRequired(): Promise<T>;
  write(value: T): Promise<void>;
  update(run: (current: T | undefined) => T | Promise<T>): Promise<T>;
  updateOr(fallback: T, run: (current: T) => T | Promise<T>): Promise<T>;
};
```

`jsonStore({ filePath })` resolves `rootDir = dirname(filePath)` and calls
`fileStore({ rootDir, private: true }).json(basename(filePath), options)`.
On Windows, the factory rejects NTFS alternate-stream and directory-index
namespace spellings before preparing its private parent. An ordinary
drive-relative path is anchored at entry and `store.filePath` exposes the
resulting absolute path; ordinary colon-bearing POSIX paths remain valid.

`durable: false` keeps sibling-temp replace/rename behavior but skips the
temp-file and parent-directory `fsync` calls. Use it only for reconstructible
metadata where lower latency matters more than crash-durability. The default
is `true`, subject to platform sync support. This store-level policy applies
to `write`, `update`, and `updateOr`; these methods have no per-call options.
For `fileStore(...).json(rel, options)`, `options.durable` overrides the parent
file store's durability, while omission or `undefined` inherits it. Modes,
identity checks, mutation serialization, and sidecar locking are unchanged.

[`allowDrvfsRenameRecovery`](atomic.md#drvfs-hidden-rename-recovery) follows
the parent store unless overridden. Each mutation captures this setting and the
`durable` and `trailingNewline` values before queueing, locking, reading, or
calling the updater. Changes to those options affect later invocations only,
including when a mutation is waiting behind another operation.

The store does **not** validate the parsed value against `T` at runtime — the cast is unchecked. Wrap with a schema (zod/valibot) if the file might be hand-edited or written by another process you don't control.

## Reading

| Method | Missing file |
|---|---|
| `read()` | Returns `undefined`. |
| `readOr(fallback)` | Returns the fallback, cloning object values with `structuredClone`. |
| `readRequired()` | Throws. |

All three parse through `Root.readJson()`. Invalid JSON throws a `SyntaxError`.
A stored JSON `null` is a value and does not select a fallback.

## `write(value)`

Atomic JSON write at `mode` (default `0o600`), creating parent dirs at `dirMode` (default `0o700`) if needed. When `lock: true` is set, takes the sidecar lock for the duration of the write.

`jsonStore` uses a private store and rejects `dirMode: "preserve"` with
`FsSafeError("invalid-path")`. Existing directories must match its numeric
permission policy. For shared directories, use `fileStore({ private: false,
dirMode: "preserve", ... }).json(...)` or standalone `writeJson`.

```ts
await store.write({ ...state, lastSeen: Date.now() });
```

## `update(run)`

Read, transform, write — under the lock if locking is enabled. Returns the new value:

```ts
const next = await store.update((prev) => ({ count: (prev?.count ?? 0) + 1 }));
```

`run` is async-friendly. The whole `read → run → write` sequence is serialized
by canonical file path inside the process. With locking enabled, the sidecar
lock is acquired inside that queue, so concurrent updaters from different
processes serialize cleanly too.

Do not call `write()`, `update()`, or `updateOr()` for the same file from inside
an update callback. That nested mutation cannot run until the outer update
finishes, so `jsonStore` rejects it immediately with
`FsSafeError("store-reentrant-update")`. Return the complete next value from the
outer callback instead. The check follows Node async context, including promise
and `queueMicrotask` boundaries.

Use `update(run)` when missing state is part of your model. Use `updateOr(fallback, run)` when the missing-file case should start from a concrete value and you want to merge into defaults:

```ts
const next = await store.updateOr({ count: 0 }, (prev) => ({ count: prev.count + 1 }));
```

## Locking

Set `lock: true` for default behavior, or pass an options object to tune:

```ts
const counter = jsonStore<{ count: number }>({
  filePath: "/var/lib/app/counter.json",
  lock: {
    staleMs: 60_000,
    timeoutMs: 10_000,
    staleRecovery: "fail-closed",
    retry: { retries: 30, minTimeout: 100, maxTimeout: 5_000, randomize: true },
  },
});
```

When `lock` is falsy, writes and updates still serialize inside this process by
canonical file path, including across separate `jsonStore` handles. They offer
no concurrency guarantees if another process also writes to the file.

The handle captures [configured lock defaults](config.md#configurefssafelocks-config)
at construction if you enable locking. With no overrides, both the timeout
and the stale threshold are 30 seconds.

JSON stores cannot approve removal of a stale lock. Even with
`staleRecovery: "remove-if-unchanged"`, `JsonStoreLockOptions` provides no
`shouldRemoveStaleLock` callback. A stale record that needs approval fails
closed with `file_lock_stale`. See [file lock recovery](sidecar-lock.md)
before arranging offline cleanup.

The default `managerKey` namespaces the `FileLockManager` per absolute file
path. The JSON-store queue is independent of the manager key, so separate
handles and custom lock-manager namespaces still cannot overlap mutations of
the same canonical file path inside one process.

## Common patterns

### Per-feature settings file

```ts
type Settings = { theme: "light" | "dark"; muted: boolean };

const settings = jsonStore<Settings>({
  filePath: path.join(homedir(), ".myapp/settings.json"),
});

// Read on boot
applySettings(await settings.readOr({ theme: "dark", muted: false }));

// Toggle on UI action
await settings.update((prev) => {
  const current = prev ?? { theme: "dark", muted: false };
  return { ...current, muted: !current.muted };
});
```

### Cross-process counter

```ts
const counter = jsonStore<{ count: number }>({
  filePath: "/var/lib/app/counter.json",
  lock: true,
});

const { count } = await counter.updateOr({ count: 0 }, (prev) => ({ count: prev.count + 1 }));
console.log("now at", count);
```

## See also

- [JSON files](json.md) — the standalone helpers `jsonStore` is built on.
- [File lock](sidecar-lock.md) — the cross-process lock used when `lock: true`.
- [File store](file-store.md) — the multi-file equivalent of this surface.
