# pathScope()

Paths supplied to a scope are literal filesystem names. In particular, `~/file`
selects a file inside a directory named `~` beneath the scope; it does not expand
the user's home directory.

`pathScope()` prepares absolute paths and returns plain `{ ok, path }` results. `resolve()` and `resolveAll()` check lexical containment without touching the filesystem; `existing()`, `files()`, and `writable()` add the filesystem checks described below. Use it to prepare paths before handing them to another library, whose file-opening and mutation behavior still applies.

```ts
import { pathScope } from "@openclaw/fs-safe/advanced";

const uploads = pathScope("/srv/uploads", { label: "uploads directory" });

const photo = uploads.resolve("user/photo.jpg");
if (!photo.ok) throw new Error(photo.error);

console.log(photo.path);
```

The result is a pathname. A symlink or a concurrent change can redirect an
independent open. For caller-controlled inputs, use [Root](root.md) for the
actual I/O. For tools that need a pathname to produce a file, see
[external outputs](output.md).

## Signature

```ts
import type { FsSafeError } from "@openclaw/fs-safe/errors";

function pathScope(rootDir: string, options: PathScopeOptions): PathScope;

type PathScopeOptions = {
  label: string;          // appears in error messages
};

type PathScopeResolveOptions = {
  defaultName?: string;   // used when the requested path is empty
};

type PathResult = { ok: true; path: string } | { ok: false; error: string };
type PathsResult = { ok: true; paths: string[] } | { ok: false; error: string };
// Illustrative result alias, not a named package export.
type DirectoryResult =
  | { ok: true; path: string }
  | { ok: false; error: string; diagnostic?: FsSafeError };

type PathScope = {
  rootDir: string;
  label: string;
  resolve(requestedPath: string, options?: PathScopeResolveOptions): PathResult;
  resolveAll(requestedPaths: string[]): PathsResult;
  existing(requestedPaths: string[]): Promise<PathsResult>;
  files(requestedPaths: string[]): Promise<PathsResult>;
  writable(requestedPath: string, options?: PathScopeResolveOptions): Promise<PathResult>;
  ensureDir(requestedPath: string, options?: PathScopeResolveOptions & { mode?: number }): Promise<DirectoryResult>;
};
```

## Methods

### `resolve(rel, options?)`

Synchronous, lexical only — no filesystem touch. Resolves the relative path against `rootDir` and verifies the result stays inside the scope. Use when you only need the path string:

```ts
const r = uploads.resolve("user/photo.jpg");
if (!r.ok) return reply(400, r.error);
console.log(r.path); // /srv/uploads/user/photo.jpg
```

If the requested path is empty, `defaultName` (when set) is used.

### `resolveAll(rels)`

Synchronous bulk resolve. Returns `{ ok: true, paths }` if every input is in scope, or `{ ok: false, error }` on the first failure.

### `existing(rels)`

Checks existing files through `Root.open()`. Both `existing()` and `files()`
can admit an absolute alias whose canonical target is under the real root.
Only `existing()` accepts missing paths. It checks the nearest existing
ancestor and rejects symlink segments for missing paths under an existing
root. If the root itself is missing it can return the lexical paths.

### `files(rels)`

Requires each admitted path to open as a regular file under the root.
The open rejects symlink components and multiply linked files. The helper
closes the handles before returning the paths.

### `writable(rel, options?)`

Async. Resolves a writable target: requires the parent directory to already
exist canonically inside the scope, refuses targets whose existing inode is a
symlink or hardlinked, and returns the absolute path to use for the write. Use
`ensureDir()` first when the parent needs to be created.

### `ensureDir(rel, options?)`

Async. `mkdir -p` inside the scope. Walks each segment, refuses any symlink in the path, creates missing directories. Optional `mode` sets the directory mode.

Failures remain nonthrowing results with `error: string`. Policy rejections
(including traversal, NUL input, symlinks and non-directory segments) omit
`diagnostic`. Operational failures from `lstat`, `realpath` or `mkdir` include
an `FsSafeError` with `code: "helper-failed"`, `category: "operational"`, and
the exact original error in `cause`, including its native `code`, `errno` and
`syscall` when available. Only `ensureDir()` adds this diagnostic; other scope
methods retain their existing result shapes.

`error` equals `diagnostic.message` for operational failures, for example
`"Could not prepare uploads directory: ENAMETOOLONG during lstat"`. Display
text bounds and escapes the label and native code/syscall, without copying
the requested path or native error message. Treat the raw cause as sensitive
local diagnostic data, not as text to return to an untrusted caller. A failure
can leave already-created parent directories; it does not roll them back or
retry through an unchecked filesystem path.

```ts
const dir = await uploads.ensureDir("inbox", { mode: 0o755 });
if (!dir.ok) {
  // Pass the cause only to an appropriately restricted local diagnostic sink.
  if (dir.diagnostic) recordLocalFailure(dir.diagnostic.cause);
  return reply(dir.diagnostic ? 500 : 400, dir.error);
}
```

## See also

- [`root()`](root.md) — method-style boundary that throws on failure.
- [Path helpers](path.md) — `isPathInside`, `safeRealpathSync`, `isWithinDir` for ad-hoc checks.
- [Errors](errors.md) — operational failures and diagnostics.
