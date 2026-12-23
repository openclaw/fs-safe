# JSON files

Use `@openclaw/fs-safe/json` for standalone operations on trusted paths.
For untrusted filenames use [Root](root.md) or the
[root-bounded structured readers](#root-bounded-structured-reads).

```ts
import {
  tryReadJson,
  readJson,
  readJsonIfExists,
  readJsonSync,
  tryReadJsonSync,
  readRootJsonSync,
  readRootJsonObjectSync,
  readRootStructuredFileSync,
  writeJson,
  writeJsonSync,
  JsonFileReadError,
} from "@openclaw/fs-safe/json";
```

## Reading

| Reader | Missing file | Other read or parse failure |
|---|---|---|
| `readJson`, `readJsonSync` | Throw | Throw |
| `readJsonIfExists` | Return `null` | Throw |
| `tryReadJson`, `tryReadJsonSync` | Return `null` | Return `null` |

All five readers accept `{ maxBytes?: number }`. Set a finite limit to bound the
read to at most `maxBytes + 1` bytes per attempt even when the file grows. A valid JSON
`null` is indistinguishable from a `null` fallback. The generic type does no
runtime validation.

```ts
const manifest = await readJson<unknown>("./manifest.json", {
  maxBytes: 256 * 1024,
});
```

When a standalone reader throws `JsonFileReadError`, inspect `reason`
(`"read"` or `"parse"`) and `cause` for the original failure.

On Windows, filesystem path inputs reject NTFS alternate-stream and
directory-index namespace spellings such as `file:stream` and
`dir::$INDEX_ALLOCATION`; ordinary colon-bearing POSIX names remain valid.
Standalone JSON writers preserve their released support for an ordinary
drive-relative destination by anchoring its leading drive designator at entry
without normalizing the remaining suffix. Any additional colon is still
rejected before filesystem access.
Strict standalone readers retain `JsonFileReadError` and expose the
`invalid-path` rejection as its cause, lenient `tryReadJson*` calls return
`null`, and root-bounded readers report an `open`/`validation` failure.

## Root-bounded structured reads

Use the root-bounded readers when you already have a trusted root directory and
a caller-controlled relative path, but you only need one synchronous structured
read instead of a full `root()` handle.

```ts
const result = readRootJsonObjectSync({
  rootDir: "/safe/workspace",
  relativePath: "plugin/openclaw.plugin.json",
  boundaryLabel: "plugin manifest",
  maxBytes: 256 * 1024,
});

if (!result.ok) {
  // reason is "open", "parse", or "invalid"
  throw new Error(result.reason);
}

console.log(result.value);
```

`readRootJsonSync()` parses any JSON value. `readRootJsonObjectSync()` only
accepts objects. `readRootStructuredFileSync()` accepts a custom parser and
validator so callers can layer JSON5, TOML, YAML, or domain-specific validation
without making `fs-safe` depend on those formats.

## Writing

### `writeJson(filePath, value, options?)`

The async writer uses two-space indentation and [`writeTextAtomic`](atomic.md#writetextatomic).
The normal path renames a complete sibling file over the destination. The
[copy fallback](atomic.md#eperm-and-copy-fallback) on `EPERM` or `EEXIST`
removes the old destination before exclusively creating a new file. Readers
can observe a missing or partial file. A failed copy can leave it that way.
Use `replaceFileAtomic()` with its default fallback policy if you require rename.

```ts
await writeJson("./state.json", state, { trailingNewline: true });
```

Options:

```ts
type WriteJsonOptions = {
  mode?: number;             // file mode (default 0o600)
  dirMode?: number | "preserve"; // default 0o777 masked by process umask
  trailingNewline?: boolean; // append "\n" if missing (default false)
  durable?: boolean;         // default true; false skips temp/parent fsync
  allowDrvfsRenameRecovery?: boolean; // opt in to verified DrvFS rename recovery (default false)
};
```

`durable: false` skips file and parent-directory synchronization without
changing the fallback policy. Use it only for reconstructible JSON state
where lower latency matters more than crash-durability.

`dirMode: "preserve"` follows the [atomic parent policy](atomic.md): existing
parents are verified without chmod; new directories finish at `0o700` on POSIX.
`writeJsonSync` has no `dirMode` option and is unaffected.

### `writeJsonSync(pathname, data, options?)`

Synchronous variant. It pretty-prints with two spaces, appends a newline,
creates parents at `0o700`, writes at `0o600`, and synchronizes the parent
directory best-effort. A retained staging descriptor carries the exact bigint
identity through rename and file-mode tightening. Publication and cleanup never
adopt a substituted temporary file: a changed identity, type or link count rejects
the write and leaves the replacement untouched. A swap detected after publication
also rejects without deleting or changing the replacement.

The only `WriteJsonSyncOptions` field is `allowDrvfsRenameRecovery`. Both writers accept it. Read the [DrvFS recovery limits](atomic.md#drvfs-hidden-rename-recovery)
before enabling this option. Independently, on `EPERM`/`EEXIST`, the sync writer's
compatibility path removes the existing destination and retries the staged-file
rename, so that fallback is temporarily non-atomic while retaining the staged
file's `0600` mode; use `replaceFileAtomic()` directly
when you need to control fallback policy.

Its private sibling temporary name is independent of the destination basename,
so staging does not lengthen a valid destination filename.

```ts
writeJsonSync("./prefs.json", { theme: "dark" });
```

For atomic text writes, use [`writeTextAtomic`](atomic.md) from `@openclaw/fs-safe/atomic`. For in-process serialization, use `createAsyncLock` from the advanced surface, or prefer [`jsonStore`](json-store.md) when you want a JSON-specific read-modify-write helper.

For credentials, use the [secret-file helpers](secret-file.md) to enforce
a private directory policy. For concurrent updates use a [JSON store](json-store.md#locking)
with locking enabled.

## See also

- [JSON store](json-store.md) — a single-file state wrapper with explicit per-call fallback (`readOr` / `updateOr`) and optional sidecar locking.
- [Atomic writes](atomic.md) — lower-level sibling-temp replacement helpers.
- [Secret files](secret-file.md) — JSON-or-text writes with mode 0600 in mode 0700 dirs.
- [Private file-store mode](file-store.md#private-mode) — root-bounded JSON+text state stores.
- [File lock](sidecar-lock.md) — cross-process coordination.
