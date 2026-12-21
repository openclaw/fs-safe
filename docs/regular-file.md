# Regular file helpers

Use `@openclaw/fs-safe/regular-file` for trusted file paths. These helpers
check the file type and identity. Use [Root](root.md) when you need to
confine caller-supplied paths to a directory.

```ts
import {
  readRegularFile,
  readRegularFileSync,
  appendRegularFile,
  appendRegularFileSync,
  resolveRegularFileAppendFlags,
  statRegularFile,
  statRegularFileSync,
  type AppendRegularFileOptions,
  type RegularFileStatResult,
} from "@openclaw/fs-safe/regular-file";
```

## Stat

### `statRegularFile(filePath)`

Async. Returns:

```ts
type RegularFileStatResult =
  | { missing: true }
  | { missing: false; stat: Stats; exactIdentity: ExactFileIdentity };
```

A non-regular file (directory, FIFO, symlink, …) throws. Missing paths return
`{ missing: true }`; existing regular files return `{ missing: false, stat, exactIdentity }`.

```ts
import { statRegularFile } from "@openclaw/fs-safe/regular-file";

const r = await statRegularFile("/var/log/app.log");
if (r.missing) return;
console.log(`size=${r.stat.size}`);
```

### `statRegularFileSync(filePath)`

Synchronous variant. Same shape.

## Read

### `readRegularFile(params)`

Async. Reads the entire file into a Buffer if it is a regular file, with `maxBytes` enforcement.

```ts
import { readRegularFile } from "@openclaw/fs-safe/regular-file";

const result = await readRegularFile({
  filePath: "/var/log/app.log",
  maxBytes: 4 * 1024 * 1024,
});
processLog(result.buffer);
```

The result is `{ buffer, stat, exactIdentity }`. Missing files preserve the normal `ENOENT`
shape; non-regular targets throw. Reads compare exact bigint identities from the
preview, opened descriptor, and current path before consuming bytes; the returned
`stat` remains numeric Node `Stats`. Unknown Windows identities receive one
re-inspection without reopening; persistent unknowns or replacements throw
`FsSafeError("path-mismatch")`.

Throws `FsSafeError` with code `too-large` if the file exceeds `maxBytes`. Other I/O errors propagate as `NodeJS.ErrnoException`.

Reads continue after short filesystem chunks even when `maxBytes` is omitted. Nonblocking opens remain enabled to reject raced FIFOs without hanging.

### `readRegularFileSync(params)`

Synchronous variant. Same shape; the only required field is `filePath`. `maxBytes` is optional.

## Append

### `appendRegularFile(options)`

Async. Opens the file in append mode, writes data, closes. Refuses non-regular targets:

```ts
import { appendRegularFile } from "@openclaw/fs-safe/regular-file";

await appendRegularFile({
  filePath: "/var/log/app.log",
  content: `[${new Date().toISOString()}] ${line}\n`,
  encoding: "utf8",
});
```

### Options

```ts
type AppendRegularFileOptions = {
  filePath: string;
  content: string | Uint8Array;
  encoding?: BufferEncoding; // default utf8 when content is string
  maxFileBytes?: number;     // skip if the resulting file would exceed this
  mode?: number;             // default 0o600
  rejectSymlinkParents?: boolean;
};
```

The helper refuses symlink and hardlinked final targets. Preview, opened
descriptor, and current pathname identities remain exact bigints through the
append boundary; rounded-equal replacements and persistent unknown Windows
identities reject before chmod or writing bytes. With
`rejectSymlinkParents: true`, it also rejects symlinked ancestor directories.
Supported option values are captured once before filesystem work, so replacing
the content, encoding, mode or cap cannot change an in-flight append. Byte-array
contents remain caller-owned; leave them unchanged until the append completes.

On POSIX, `O_NONBLOCK` prevents a no-reader FIFO substituted before open from
stalling admission. A confirmed non-regular target is refused before chmod or
append; other open errors propagate unchanged. This safeguard does not change
ordinary regular-file append semantics or require read permission.

The requested mode is applied through the admitted descriptor **before** any
content is appended, so an existing file is tightened first. On successful
completion, explicitly requested POSIX special bits are reapplied after the
content write, which can otherwise clear set-ID bits. An initial chmod failure
leaves the content untouched; a write or final chmod failure can leave appended
content and is not rolled back. Windows does not enforce POSIX mode semantics.

### `appendRegularFileSync(options)`

Synchronous. Same options and mode ordering. Writes the complete input through
the already-open descriptor, including when an individual write is short.

### `resolveRegularFileAppendFlags()`

Helper that returns the append helpers' `O_WRONLY | O_APPEND | O_CREAT` flags,
plus `O_NOFOLLOW` where the platform provides it and `O_NONBLOCK` on POSIX
where available. Windows flags are unchanged:

```ts
import { resolveRegularFileAppendFlags } from "@openclaw/fs-safe/regular-file";

const flags = resolveRegularFileAppendFlags();
```

## Difference from `Root` methods

| `regular-file` | `Root` |
|---|---|
| Absolute paths only. | Relative to the root. |
| Verifies path and descriptor identity around reads. | Enforces the same checks within a trusted root. |
| Caller must be confident the path is trusted. | Boundary check is automatic. |
| Stat reports missing explicitly; reads throw on missing/non-file. | Throws `FsSafeError` with `code`. |

If your call site already trusts the path (it came from your own config, not a caller), `regular-file` is a thinner, faster surface. If the path is caller-influenced, prefer `root()` or wrap in [`pathScope()`](path-scope.md).

## Creating a missing file

A stat result cannot reserve the path. To seed a file without replacing a
concurrent writer's version, use [`Root.create()`](writing.md#write-verbs)
and handle `already-exists`.

## See also

- [Reading](reading.md) — `Root` reads with boundary checks.
- [Atomic writes](atomic.md) — for atomic write semantics, prefer `replaceFileAtomic`.
- [`fs.appendFile`](https://nodejs.org/api/fs.html#fsappendfilepath-data-options-callback) — Node's stock append, without regular-file gating.
