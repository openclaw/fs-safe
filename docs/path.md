# Path helpers

Use `@openclaw/fs-safe/path` to compare paths or inspect errors. A path
comparison cannot pin a subsequent open. Use [Root](root.md) for I/O on
caller-supplied names.

```ts
import {
  isPathInside,
  isPathInsideWithRealpath,
  isWithinDir,
  resolveSafeBaseDir,
  safeRealpathSync,
  safeStatSync,
  assertNoNulPathInput,
  assertNoUnsafeDeviceReadPath,
  isUnsafeDeviceReadPath,
  isNotFoundPathError,
  isSymlinkOpenError,
  hasNodeErrorCode,
} from "@openclaw/fs-safe/path";
```

## Boundary checks

### `isPathInside(rootDir, target)`

Pure lexical check. Returns `true` if `target` is `rootDir` itself or a descendant, after normalizing both inputs. **Does not** touch the filesystem — does not follow symlinks.

```ts
isPathInside("/srv/uploads", "/srv/uploads/photo.jpg");      // true
isPathInside("/srv/uploads", "/srv/uploads/../escape.txt");  // false
isPathInside("/srv/uploads", "/srv/uploads-other/x");        // false
isPathInside("/srv/uploads", "/srv/uploads");                // true (root itself counts)
```

The check is platform-aware: on Windows, paths are normalized for case and separator before comparison. This is deliberately a string-only, lexical answer; case folding does not prove that two differently cased prefixes name the same directory on a case-sensitive Windows directory. Root operations perform their own filesystem-identity admission when containment depends on case folding. A target on a different UNC share or device namespace than `rootDir` is never inside it: hosts and shares compare with ASCII-only case folding, and namespace spellings whose share or device cannot be identified count as outside unless spelled exactly under `rootDir` (see the [security model](security-model.md)).
It is a lexical comparison, not a filesystem-admission boundary: it does not
reject Windows alternate data streams or index-allocation aliases. Use a
filesystem operation such as `root()` when a caller-controlled path will be
opened or mutated.

### `isPathInsideWithRealpath(rootDir, target, opts?)`

Synchronous. First requires lexical containment with `isPathInside`, then resolves both inputs through `realpath` and checks containment again. A lexically outside path is rejected even if its resolved target is inside the root.

```ts
isPathInsideWithRealpath("/srv/uploads", "/srv/symlink-to-elsewhere"); // false
```

```ts
type Options = {
  requireRealpath?: boolean;            // default true
  cache?: Map<string, string>;
};
```

Does not throw on missing inputs — `realpath` failures are absorbed by the underlying `safeRealpathSync`. By default (`requireRealpath: true`) the function returns `false` when either input cannot be resolved. Pass `{ requireRealpath: false }` to fall back to the lexical answer from `isPathInside` instead.
On Windows it returns `false` for namespace aliases in either raw input or in
a canonical value returned by `realpath` or the supplied cache. The
`requireRealpath: false` fallback does not admit those aliases.

### `isWithinDir(rootDir, targetPath)`

Convenience wrapper around `isPathInside`. Same semantics, different name kept for callers that prefer the noun phrase.

### `resolveSafeBaseDir(rootDir)`

Resolve a base directory to an absolute, normalized form ready for prefix comparison. Pre-normalized directories make subsequent `isPathInside` checks unambiguous.

```ts
const base = resolveSafeBaseDir("/srv/uploads/.");  // "/srv/uploads/"
```

## Realpath and stat

### `safeRealpathSync(targetPath, cache?)`

Synchronous `realpath` that returns `null` instead of throwing on any error. Pass an optional `Map<string, string>` to cache results across calls within a single operation.

```ts
const real = safeRealpathSync("/srv/uploads/photo.jpg");
if (real === null) return notFound();
```

All `realpath` failures collapse to `null` — there is no distinction between `ENOENT`, `EACCES`, and other I/O errors. Use `fs.realpathSync` directly if you need to branch on the error code.
It keeps Node's ordinary `realpath` handling of dot segments and symlinks. On
POSIX it then returns the on-disk spelling, so a path typed with different
letter case on a case-insensitive volume resolves to the same string that root
admission uses. This convenience wrapper is not a caller-path admission boundary
on its own.

### `safeStatSync(targetPath)`

Synchronous `stat` that returns `Stats` on success and `null` on any failure,
including missing paths and permission errors. Use `fs.statSync` directly when
the distinction matters.
Like `safeRealpathSync`, it does not apply the pathname-admission policy used
by the higher-level filesystem boundaries.

```ts
const stat = safeStatSync("/srv/uploads/photo.jpg");
if (!stat?.isFile()) return notFound();
```

### `assertNoNulPathInput(filePath, message?)`

Throws `FsSafeError` with code `invalid-path` when a path string contains an embedded NUL byte. Use it before calling Node `fs` APIs directly; Node's native error can include raw path text in the message.

### `assertNoUnsafeDeviceReadPath(filePath, options?)`

Throws `FsSafeError` with code `device-path` when a read target is a known unsafe device or process-fd path. The built-in read/open helpers call this automatically before opening files; use it only when you are building your own read primitive.

```ts
assertNoUnsafeDeviceReadPath("/dev/zero"); // throws on POSIX
isUnsafeDeviceReadPath("/dev/fd/0");       // true on POSIX
```

The check is intentionally not a normal consumer policy knob. Safe read APIs reject these targets by default because they can block forever, stream indefinitely, or alias process file descriptors.

## Error inspection

### `isNotFoundPathError(err)`

`true` if the error has code `ENOENT` (file or directory missing) or `ENOTDIR` (a path component is not a directory).

### `isSymlinkOpenError(err)`

Returns `true` for `ELOOP`, `EINVAL`, and `ENOTSUP`. Interpret these codes
in the context of a no-follow open. Other operations can return them for
unrelated reasons.

### `hasNodeErrorCode(err, code)`

Returns `true` for a non-null object with the matching `code` property.
The object need not be an `Error`. See [error handling](errors.md).

## Path-policy helpers

`path-policy.ts` exposes two assertions used by `root()` internally; they are exported for callers building their own helpers:

```ts
import {
  assertNoPathAliasEscape,
  assertNoHardlinkedFinalPath,
  PATH_ALIAS_POLICIES,
} from "@openclaw/fs-safe/advanced";
```

- `assertNoPathAliasEscape({ absolutePath, rootPath, boundaryLabel, policy? })` — async. Applies root path resolution and final hardlink checks. `policy` defaults to `PATH_ALIAS_POLICIES.strict`; `PATH_ALIAS_POLICIES.unlinkTarget` permits final symlink and hardlink aliases for unlink operations.
- `assertNoHardlinkedFinalPath({ filePath, root, boundaryLabel, allowFinalHardlinkForUnlink? })` — async. Rejects a regular file with `nlink > 1`; missing paths and nonregular resolved entries are ignored. Setting `allowFinalHardlinkForUnlink: true` skips this check for unlink operations.

Use these when writing a custom helper that wants the same guards `root()` uses but with different surrounding logic.

## See also

- [`root()`](root.md) — the high-level boundary that uses these checks internally.
- [`pathScope()`](path-scope.md) — `Result`-style scope checks.
- [Reading](reading.md) — `Root.read()` and friends use `isPathInside` + identity checks.
