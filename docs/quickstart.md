# Quickstart

[Install fs-safe](install.md) and choose an existing directory you control.
The examples use the same handle throughout.

## 1. Build a root

```ts
import { FsSafeError, root } from "@openclaw/fs-safe";

const fs = await root("/srv/jobs/incoming");
```

`root()` resolves a symlinked root to its canonical directory and records its
identity. A missing directory fails with `not-found`. Create it before calling
`root()`. See [Root defaults](root.md#signature) for shared policy options.

## 2. Read and write text

```ts
await fs.write("notes/today.txt", "hello\n");
const text = await fs.readText("notes/today.txt");
```

Replacement writes use a sibling temp file plus `rename`, so a partial write
never appears at the destination. Reads open with `O_NOFOLLOW` where available
and verify the opened fd matches the path identity before returning the buffer.

`create()` is the don't-clobber variant of `write()` and throws `already-exists` when the target is already there:

```ts
await fs.create("notes/README.md", "seed\n"); // throws if it already exists
```

Default create-only writes can expose incomplete content on the JavaScript
fallback. Pass `{ atomic: true }` to stage complete content before publication.
When hardlinks are refused, staged publication can still expose an empty
destination placeholder before replacing it with the completed file. See
[atomic creation](writing.md#atomic-buffered-creation) and
[publication without hardlinks](writing.md#publication-without-hardlinks).

## 3. Write and parse JSON

```ts
type Config = { tokens: string[]; updatedAt: string };

await fs.writeJson("state/config.json", { tokens: [], updatedAt: new Date().toISOString() }, {
  space: 2,
});

const config = await fs.readJson<Config>("state/config.json");
```

`writeJson` stringifies and writes atomically. `readJson` reads through the same boundary and parses; validate the shape at your application boundary if it came from a less-trusted source.

## 4. Move and remove with native support

```ts
await fs.move("notes/today.txt", "notes/yesterday.txt");
await fs.remove("notes/yesterday.txt");
```

The default no-clobber `move()` requires native support. On Linux and Android, `auto` can
fall back when no-replace rename is unsupported; its directory fallback can
replace a concurrently created empty directory. Use native `require` when
that must fail closed. See the [move contract](writing.md#fs-move-from-to-options).
A move can fail after publication. Check both names before recovery.

`remove()` removes files and empty directories by default. For a non-empty
directory, pass `{ recursive: true }`; use `maxEntries`, `maxDepth`, and `signal`
to bound the work. See [Writing](writing.md) for removal ordering, limits, and
partial-removal semantics.

## 5. Inspect

```ts
const here = await fs.exists("state/config.json"); // boolean
const stat = await fs.stat("state/config.json");   // { isFile, isDirectory, size, mtimeMs, ... }
const names = await fs.list("state");              // string[]
const entries = await fs.list("state", { withFileTypes: true }); // DirEntry[]
```

These results are advisory. Another process can replace a file after the
check. Use the [read](reading.md) or [write](writing.md) method itself to
check identity during I/O.

## 6. Catch escapes

```ts
try {
  await fs.write("../escape.txt", "x");
} catch (err) {
  if (err instanceof FsSafeError && err.code === "outside-workspace") {
    console.log("Rejected a path outside the workspace");
  } else {
    throw err;
  }
}
```

Check the error type before branching on its [code](errors.md). Other errors,
including JSON parse errors, can propagate directly.

## Where to next

Read the [security model](security-model.md) before relying on containment
during concurrent mutations. For other tasks, see [atomic replacement](atomic.md) of a
trusted absolute path, [archive extraction](archive.md), and
[private scratch directories](temp.md#private-temp-workspaces).
