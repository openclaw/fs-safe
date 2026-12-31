# Reading

Use `read()` for the full result, `readBytes()` for a buffer, `readText()` for a
string, or `readJson()` to parse JSON. Use `open()` to stream through an owned
handle.

## What every read does

On POSIX, `root()` acquisition and `Root.open()`/read admission use asynchronous
metadata and canonicalization, including `~` expansion and bounded-read size
observations. Bun uses the native resolver on a worker to preserve physical path,
permission, and record-lock semantics. The optional native addon can still load
synchronously on first use. File data is read asynchronously.
Canonical paths retain native realpath spelling, including Windows short paths.

Windows retains synchronous metadata and final admission to preserve native
namespace and delete-sharing behavior. Explicit synchronous APIs and custom
`openRootFile` `ioFs` adapters also retain their synchronous contract. This does
not make every fs-safe operation nonblocking: stat/list/walk observation guards,
archive extraction, copy, publication, move, directory modes, and supporting lock,
queue, and secret-file operations may still use synchronous metadata or durability
calls.

Reads check the path and the opened file before consuming bytes or returning
a handle. The default policy rejects symlinks (`symlink`) and regular files
with multiple links (`hardlink`). To allow directory aliases within the root,
set `symlinks: "follow-parents-within-root"`. Only `"follow-within-root"` also
allows a contained final symlink.

See the [read-side security model](security-model.md#symlinks-read-side) for
the order of identity checks and the remaining race window. Standalone
absolute-file helpers have no captured Root identity.

## Read shapes

### `fs.read(rel, options?)`

The full result. Use it when you need both the bytes and the verified `realPath` or `stat`:

```ts
const { buffer, containment, exactIdentity, realPath, stat } = await fs.read("notes/today.txt");
console.log(`${stat.size} bytes at ${realPath}`);
```

### `fs.readText(rel, options?)`

`buffer.toString(encoding)`. Defaults to `"utf8"`; encoding is a per-call text
option, not a `RootDefaults` field:

```ts
const utf16 = await fs.readText("doc.txt", { encoding: "utf16le" });
```

### `fs.readBytes(rel, options?)`

The buffer alone. Useful when you don't care about the realPath or stat:

```ts
const png = await fs.readBytes("image.png");
```

### `fs.readJson<T>(rel, options?)`

`readText` + `JSON.parse`. The generic is a *cast*, not a validator — validate the parsed value at your application boundary if it came from a less-trusted source.

```ts
type Config = { tokens: string[] };
const config = await fs.readJson<Config>("config.json");
```

For trusted paths outside the Root API, see the [standalone JSON helpers](json.md).

### `fs.open(rel, options?)`

Returns an `OpenResult` with a `FileHandle` in `handle`, `containment: "best-effort"`, `realPath`, `exactIdentity`, and `stat`. Use this for streaming or partial reads, and **always close the handle**.

`open()` accepts `RootOpenOptions`: the read symlink and hardlink policies,
without `maxBytes`. It does not consume bytes or apply the Root's read-size
budget to later handle or stream operations. Bound that I/O in the caller, or
use `read()` / `readBytes()` when the library should enforce the whole-file cap.
The result also supports `await using` for automatic handle cleanup.

```ts
const opened = await fs.open("large.log");
try {
  const stream = opened.handle.createReadStream();
  for await (const chunk of stream) {
    process.stdout.write(chunk);
  }
} finally {
  await opened.handle.close();
}
```

## Read options

```ts
type RootReadOptions = {
  hardlinks?: "reject" | "allow";   // override defaults.hardlinks
  maxBytes?: number;                // refuse reads larger than this many bytes
  symlinks?: "reject" | "follow-within-root" | "follow-parents-within-root"; // override defaults.symlinks
};
```

Buffered Root reads default to `DEFAULT_ROOT_MAX_BYTES` (16 MiB), exported
from both the main entry and `@openclaw/fs-safe/root`. With a finite cap, the library reads up to `maxBytes + 1` and throws `too-large` if there is more. Values must be non-negative safe integers or positive `Infinity`; zero is an active cap, while `Infinity` disables it. Explicitly forwarding `undefined` preserves the Root default.

Safe reads always add the platform's nonblocking open flag where available so a raced FIFO cannot pin a worker indefinitely. Whole-file reads continue after short chunks, including on WSL 9p mounts; a short read alone is not treated as EOF. This also applies when the byte cap is disabled.

## `readRootFileFast()`

`readRootFileFast(fs, rel, { maxBytes? })` returns the same `ReadResult` as
`fs.read(rel)` for callers that read many files they just listed, such as a
search over a directory tree. It always rejects symlinks and files with
multiple links, whatever the Root defaults say. It is a separate export, so
custom `Root` implementations are unaffected.

```ts
import { readRootFileFast, root } from "@openclaw/fs-safe";

const workspace = await root("/srv/workspace");
const { buffer } = await readRootFileFast(workspace, "notes/plan.md", { maxBytes: 256 * 1024 });
```

Instead of observing every path component, it checks:

1. The root identity must be unchanged, the parent directory's canonical path
   must equal its lexical path inside the canonical root, and the unsafe device
   path check must pass. A path behind a
   symlinked parent fails with `path-mismatch` without being opened; a missing
   parent fails with `not-found`.
2. A no-follow `lstat` must show a regular file. Its exact identity must match
   the descriptor opened next with `O_NOFOLLOW`, `O_NONBLOCK` and `O_NOCTTY`.
3. The descriptor's path must equal the requested path. On Linux this is read
   from `/proc/self/fd`; elsewhere the requested path is canonicalized and must
   name the same file as the descriptor.
4. A fresh no-follow `lstat` must name the descriptor's file with a single link,
   and the root identity must be unchanged, before any bytes are read.

All metadata calls are asynchronous. Failures use the same codes as `read()`,
including `symlink`, `hardlink`, `not-file`, `not-found`, `too-large`,
`device-path`, `permission-denied`, `invalid-path` and `path-mismatch`. The
function requires a `Root` created by fs-safe. As with
`read()`, a parent swapped between the checks and the open can make one open
land outside the root; that file is rejected without reading any bytes.

`rel` should use the on-disk spelling with plain name segments, such as a name
returned by `list()` or `walk()`. On macOS a case or Unicode variant that
`read()` would canonicalize fails with `path-mismatch`. Paths with `..`, `.`,
empty segments or a trailing slash, absolute paths, `~` paths, and Windows use
`read()` with the same symlink and hardlink rejection.

## `readAbsolute()` and `reader()`

Some APIs hand you an absolute path that the caller has already produced. Going back to a relative form just to call `read()` is awkward, so the library exposes:

```ts
fs.readAbsolute(absPath, options?)   // ReadResult, abs path must be inside the root
fs.reader(options?)              // (path) => Promise<Buffer>
```

`readAbsolute` accepts absolute paths using either the configured root spelling
or its canonical real path. This includes roots configured through a directory
symlink or Windows junction. Anything outside the root throws
`outside-workspace`. It also accepts relative paths for compatibility, but use
`read()`/`readBytes()` when the input contract is explicitly relative.

`reader()` returns a closure that takes either a relative or an absolute path and returns a Buffer. Useful for plugging `fs-safe` into framework loader hooks:

```ts
const load = fs.reader({ maxBytes: 4 * 1024 * 1024 });
await someLibrary.parseTemplate({ load });
```

## Inspection vs reading

`fs.exists`, `fs.stat`, and `fs.list` are advisory. They are safe to call to drive UI or decisions, but they do **not** pin the file:

```ts
if (await fs.exists("notes/today.txt")) {
  // the file existed when stat() ran — it may not now
  const text = await fs.readText("notes/today.txt"); // this is the call that pins
}
```

A symlink swap between `exists` and `readText` is checked again by the read; the boundary and its documented race window are per-call.

## Streaming patterns

### Read into a writable stream

```ts
import { pipeline } from "node:stream/promises";

const opened = await fs.open("large.log");
try {
  await pipeline(opened.handle.createReadStream(), process.stdout);
} finally {
  await opened.handle.close();
}
```

### Read in chunks

```ts
const opened = await fs.open("large.bin");
try {
  const buf = Buffer.alloc(64 * 1024);
  let off = 0;
  while (true) {
    const { bytesRead } = await opened.handle.read(buf, 0, buf.length, off);
    if (bytesRead === 0) break;
    consume(buf.subarray(0, bytesRead));
    off += bytesRead;
  }
} finally {
  await opened.handle.close();
}
```

## Synchronous open batches

`createRootFileOpenBatchSync()` from `@openclaw/fs-safe/advanced` returns an
explicitly scoped batch for repeated `openRootFileSync` calls:

```ts
import fs from "node:fs";
import { createRootFileOpenBatchSync } from "@openclaw/fs-safe/advanced";

using batch = createRootFileOpenBatchSync();
for (const absolutePath of sourceFiles) {
  const opened = batch.openFile({ rootPath: sourceRoot, absolutePath, boundaryLabel: "source" });
  if (!opened.ok) throw opened.error;
  try {
    consume(fs.readFileSync(opened.fd));
  } finally {
    if (opened.close) opened.close();
    else fs.closeSync(opened.fd);
  }
}
```

`openFile()` accepts `OpenRootFileSyncParams` and returns the same
`RootFileOpenResult` as `openRootFileSync()`. On Windows, canonical drive paths
with the default symlink rejection reuse a native root descriptor within the
batch. Native opens reject every reparse component beneath that root. Each open
still checks the root and current leaf identities, applies its hardlink and
byte-limit policy, and runs the final root/file/root confinement fence. Replacing
an admitted root rejects later native opens; file contents and file identities
are never cached. Other platforms, unavailable native support, other path
spellings, explicit canonical-root hints, custom filesystem adapters, and
symlink-following policies retain the ordinary per-open admission path.

Successful native batch opens include an idempotent `opened.close()` bound to
the descriptor's originating native closer. Always use it when present, including
after changing native configuration; otherwise close the Node-opened descriptor
with `fs.closeSync(opened.fd)`. The optional method preserves the existing result
fields and ordinary one-shot/fallback results. Do not close the same descriptor
through both methods.

Successful opens transfer descriptor ownership to the caller. Batch `close()` and
`Symbol.dispose` release retained root descriptors, are idempotent, and do not close
previously returned descriptors. Opening after close returns a validation
failure with code `invalid-path`. Keep batches scoped to one operation rather
than retaining them as a process-wide filesystem cache.

For failures, see the [error code reference](errors.md#code-reference).

## Exact identity metadata

`OpenResult`, `WritableOpenResult`, `ReadResult`, and advanced `openRootFile()` /
`openRootFileSync()` results include immutable bigint `exactIdentity` alongside
`stat: Stats`. The legacy stat and companion derive from the same descriptor
observation. Use the companion for later identity checks, especially on Windows;
retain it rather than re-statting a pathname after closing the handle.
`readRegularFile()` / `readRegularFileSync()`, `statRegularFile()` /
`statRegularFileSync()`, and `readSecureFile()` follow the same rule.
