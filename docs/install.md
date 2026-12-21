# Install

`@openclaw/fs-safe` ships as ESM for Node.js 22 or newer. Check the
[supported native platforms](#supported-native-platforms) if your application
requires a particular native operation.

## Package managers

```bash
pnpm add @openclaw/fs-safe
```

```bash
npm install @openclaw/fs-safe
```

```bash
yarn add @openclaw/fs-safe
```

```bash
bun add @openclaw/fs-safe
```

## Bun runtime

CI tests Bun 1.4.4 with the matching native package on macOS, Linux, and Windows.
On macOS and Linux, fs-safe uses its Rust N-API addon to call the system
`realpath` implementation for native resolution. Ordinary resolution follows
Node's component walk, including lexical normalization of expanded symlink
targets, in Rust, with a 1,024-link expansion limit that returns `ELOOP` for
excessive or cyclic expansion. This works around Bun path-resolution defects that
otherwise reject restrictive permissions and confuse literal POSIX backslashes
with directory separators. The OS still resolves symlinks and canonical file
names; fs-safe retains its confinement and file-identity checks.

This works with `bun --jitless` and needs no runtime FFI or JIT. Use native mode
`auto` or `require` with the matching addon installed. `FS_SAFE_NATIVE_MODE=off`
still disables all addon loading; `auto` without the addon falls back to Bun's
resolver. Those configurations can encounter limitations with restrictive
permissions, sockets, literal backslashes, and symlink/parent traversal. Use
Node if you need full compatibility without the addon. On Bun POSIX, `require`
also rejects canonicalization when the addon or its canonicalizer is unavailable.

Node and Windows use their existing runtime canonicalizers. On Windows, Bun's
recursive directory creation receives an absolute spelling that preserves raw
path components, working around its rejection of existing relative `.` and `..`
directories. Windows native descriptor-relative operations require Bun to expose
the paired libuv descriptor bridge from its host executable; a missing or partial
bridge fails explicitly with `ENOTSUP`. Public paths and caller-supplied filesystem
adapters remain unchanged.

See [Bun #42374](https://github.com/oven-sh/bun/pull/42374) and the
[contributor guide](contributing.md#test) for compatibility testing.

## TypeScript

Each JavaScript entry point ships with TypeScript declarations.

```ts
import { root, FsSafeError } from "@openclaw/fs-safe";
import { writeJson } from "@openclaw/fs-safe/json";
import { extractArchive } from "@openclaw/fs-safe/archive";
```

A working `tsconfig.json` for consumers:

```jsonc
{
  "compilerOptions": {
    "target": "es2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true
  }
}
```

## Subpath exports

Use the main entry for the common surface, or the focused subpaths when you want a leaner import or to depend on a narrower contract:

| Subpath | Contents |
|---|---|
| `@openclaw/fs-safe` | Common root, config, output, lock, native-mode, and error exports. |
| `@openclaw/fs-safe/root` | `root()`, `Root`, `RootDefaults`, and root-walk types. |
| `@openclaw/fs-safe/copy` | [Directory copying and cloning](copy.md), clone-source creation, filesystem probes, and clone metadata. |
| `@openclaw/fs-safe/guest` | [Guest filesystem protocol](guest.md): Python source and exit constants for caller-owned transports. |
| `@openclaw/fs-safe/config` | [Native and lock defaults](config.md) for this module instance. |
| `@openclaw/fs-safe/path` | `isPathInside`, `safeRealpathSync`, `isWithinDir`, error helpers. |
| `@openclaw/fs-safe/file-identity` | File identity comparison and exact identity types. |
| `@openclaw/fs-safe/file-io` | Guarded root-file opens and copies, bounded and positional reads, descriptor transfers and writes. |
| `@openclaw/fs-safe/regular-file` | Regular-file reads, stats, and appends with their existing path and identity checks. |
| `@openclaw/fs-safe/root-path` | Root-path resolution, existing-prefix resolution, and suffix-alias probes. |
| `@openclaw/fs-safe/output` | Guarded staging/finalization for libraries that require an absolute output path. |
| `@openclaw/fs-safe/json` | `tryReadJson`, `readJson`, `readJsonIfExists`, `writeJson`, sync variants. |
| `@openclaw/fs-safe/store` | [File and JSON stores, durable JSON queues](store.md). |
| `@openclaw/fs-safe/secret` | Secret file read/write helpers. |
| `@openclaw/fs-safe/pipe` | Native-owned, reopenable anonymous pipes for one-shot child input. |
| `@openclaw/fs-safe/atomic` | `replaceFileAtomic`, `writeTextAtomic`, `replaceDirectoryAtomic`, `movePathWithCopyFallback`. |
| `@openclaw/fs-safe/durability` | Pinned directories, strict sync, durable directory creation, exclusive publication, and streaming SHA-256. |
| `@openclaw/fs-safe/temp` | `tempWorkspace`, `withTempWorkspace`, sync variants, `resolveSecureTempRoot`. |
| `@openclaw/fs-safe/secure-temp-root` | [Secure temp root](temp.md#secure-temp-root) resolution without workspace/store imports. |
| `@openclaw/fs-safe/secure-file` | `readSecureFile` for pinned absolute file reads with permissions checks. |
| `@openclaw/fs-safe/file-lock` | `acquireFileLock`, `withFileLock`, `createFileLockManager`, and related lock types. |
| `@openclaw/fs-safe/watch` | [Guarded filesystem observation](watch.md) with advisory native hints and polling. |
| `@openclaw/fs-safe/permissions` | POSIX mode helpers, Windows ACL inspection/remediation, raw owner/ACE facts, and private-directory creation. |
| `@openclaw/fs-safe/walk` | `walkDirectory`, `walkDirectorySync`, related types. Budget-bounded, not root-bounded. |
| `@openclaw/fs-safe/archive` | `extractArchive`, `readArchiveEntry`, kind resolution, policy types, limits, and preflight helpers. |
| `@openclaw/fs-safe/advanced` | Lower-level composition helpers: path scopes, root-file open, install paths, local-root readers, temp-file targets, sibling-temp writes, regular-file helpers, `pathExists`, `withTimeout`, and related advanced types. This surface is less stable than the focused public subpaths. |
| `@openclaw/fs-safe/errors` | [Error types and classifiers](errors.md), including `FsSafeError` and `isNoReplaceUnsupported`. |
| `@openclaw/fs-safe/types` | Shared types: `DirEntry`, `PathStat`, `BasePathOptions`, … |
| `@openclaw/fs-safe/test-hooks` | [Test-only hooks](testing.md#hooks-api) for injecting races; registration requires `NODE_ENV=test` or `VITEST=true`. |
| `@openclaw/fs-safe/package.json` | Package metadata. |

## Runtime dependencies

`@openclaw/fs-safe` bundles an import-free WASM build of its Rust TAR parser and zstd/bzip2 codecs for guarded [archive extraction and bounded entry reads](archive.md). Plain TAR, gzip, zstd, and bzip2 work in `off` and missing-native `auto`, including installs with all optional dependencies omitted; gzip uses Node's built-in decoder. These archive fallbacks need no runtime interpreter, download, or consumer compiler. ZIP fallback uses lazily loaded optional `jszip` and reports a missing-dependency error without it. Public subpaths remain safe to import with all optional dependencies omitted, but imports do not prove native availability. Native `require` remains strict, and an available native operation's failure never triggers a WASM retry.

There are no peer dependencies. Exact-version optional packages carry the
native targets and npm-compatible OS, CPU, and Linux libc filters install only
the matching binary. Windows ARM64 Node selects
`@openclaw/fs-safe-win32-arm64-msvc`; x64 Node on the same host selects the x64
package. Consumers do not run a Rust build, download code at
runtime, or execute a postinstall step. Omitting optional dependencies keeps
fallback-capable operations working in `auto` or `off`. Native-only
features, including strict owned-tree temp cleanup, retained-directory staging,
and atomic `rename-noreplace` (including the default no-clobber `Root.move()`),
remain unavailable. For a missing, incompatible, or disabled binding, no-clobber
`Root.move()` reports `helper-unavailable`. Inspect `cause` for the original
loader failure, such as a missing library or incompatible glibc.

Upgrading an existing 0.5 consumer? Follow [Migrating to 0.6](migrating-to-0.6.md)
before deploying with native mode `require` or native-only features.

### Older Linux kernels and seccomp

The native addon supports kernels without `openat2` (before Linux 5.6) and
containers returning `ENOSYS` or probe-time `EPERM` for that syscall. Beneath
opens use a guarded no-follow component walk and report `best-effort`.
Nested no-clobber moves retain native parent admission and exact identity checks;
keep native mode enabled. If `renameat2(RENAME_NOREPLACE)` is also unsupported,
Linux `auto` uses [move fallbacks](writing.md#fs-move-from-to-options), including
a directory rename that can replace a concurrently created empty directory.
Native `require` refuses these fallbacks. Strict bounded cleanup still
requires `openat2` with `RESOLVE_NO_XDEV` and reports `helper-unavailable`
without it. See [Linux capability behavior and limits](native.md#linux-without-openat2).

### Windows security fallback

Windows pathname permission inspection, raw owner/DACL inspection, private-directory creation, and secure-file
reads work without the addon in `auto` or `off` mode using the packaged
`windows-security-helper.exe`. This prebuilt AnyCPU console application targets
.NET Framework 4.6.2 or newer (CLR v4.0.30319), with the modern path handling
used by Windows PowerShell 5.1. It runs as native x64 on x64 Windows and native ARM64 on Windows
11 ARM with .NET Framework 4.8.1, including when the calling Node is x64.
No compiler, .NET SDK, or PowerShell is needed by this fallback at runtime.

Each check starts a separate helper process. The compatibility owner/ACL query
passes `["owner", targetPath]` as arguments and preserves .NET's named security
lookup and ACL normalization. Other paths and expected identities stay
in environment variables, and descriptor checks inherit the actual borrowed
handle through stdin. No security facts are cached or checks combined. The
fallback preserves private DACLs at creation and inspects the same open handle
that supplies secure-file bytes. Each capability emits a path-free
`FS_SAFE_NATIVE_FALLBACK` warning once per feature per module instance.
It names the native availability reason and expected package version; see
[troubleshooting fallback warnings](native-helper.md#troubleshooting-fallback-warnings).

Release Windows native addons and `windows-security-helper.exe` are
Authenticode-signed by **OpenClaw Foundation** with a timestamp. The executable
is included in the main npm package and covered by its npm provenance, just
like its JavaScript. Source lives in the repository; consumers receive only the
executable. Missing or disallowed execution fails closed with a rebuild/reinstall
hint. Signing does not guarantee acceptance by every Smart App Control,
AppLocker, or WDAC policy; local policy can still block execution in user
directories. There is no PowerShell retry. Such hosts can also restrict
PowerShell to Constrained Language Mode, where the former Add-Type fallback
was unavailable. The package does not bypass policies or add exclusions.

Native `require` still rejects a missing binding or capability, and an available
native operation's error never triggers a command retry. See
[Permissions](permissions.md), [Secure file reads](secure-file.md), and
[reproducible helper builds](native.md#windows-helper-build).

## Native helper policy

### Supported native platforms

Prebuilt bindings cover Linux x64/arm64 (GNU glibc **2.28 or newer**, or musl),
macOS x64/arm64, Windows x64/arm64, Android arm64 (API 26+), and FreeBSD 14.4+
x64/arm64. Android uses the [guarded component walk](native.md#android-arm64-api-26-and-newer)
and never probes `openat2`. FreeBSD provides the
[documented subset](native.md#freebsd-14-4-and-newer); its other operations retain
guarded fallbacks in `auto`. The GNU baseline includes RHEL 8, Rocky Linux 8,
and AlmaLinux 8. A compatible Node 22+ runtime and the kernel/filesystem features
required by each operation are still necessary; a loadable addon alone does not
guarantee every native capability. Systems older than glibc 2.28 are outside the
GNU binary support floor.

### Loading modes

Configure `auto` (default), `off`, or `require` before first use with
`configureFsSafeNative()` or `FS_SAFE_NATIVE_MODE`. See
[Native helper policy](native-helper.md#modes) for mode selection, loader lifetime,
and strict failure behavior. Temp workspace `cleanupSafety` is a separate policy;
see the [temp workspace contract](temp.md#private-temp-workspaces).

## Verify the install

Run this example as an ES module. It creates a fresh directory, checks a
round trip and a rejected escape, then removes the directory.

```ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsSafeError, root } from "@openclaw/fs-safe";

const dir = await mkdtemp(join(tmpdir(), "fs-safe-smoke-"));
try {
  const workspace = await root(dir);
  await workspace.write("hello.txt", "ok");
  assert.equal(await workspace.readText("hello.txt"), "ok");
  await assert.rejects(
    workspace.readText("../escape.txt"),
    (error) => error instanceof FsSafeError && error.code === "outside-workspace",
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
```

A successful run exits silently. To check native loading separately,
[probe the addon](config.md#getfssafenativestatus-options). Continue with the
[quickstart](quickstart.md) and [security model](security-model.md).
