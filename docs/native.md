---
title: Native architecture
description: "The platform-specific native bindings, fd-relative beneath model, platform mechanisms, loader security, and JavaScript fallback contract."
---

# Native architecture

Use the native binding when you need descriptor-relative mutations, event
watches or a [native-only operation](#what-needs-the-native-binding).
Check the deployment at startup, including inside each Worker.

```ts
import { configureFsSafeNative, getFsSafeNativeStatus } from "@openclaw/fs-safe/config";

configureFsSafeNative({ mode: "require" });
const status = await getFsSafeNativeStatus({ probe: true });
if (!status.loaded) throw new Error(status.guidance ?? status.reason);
```

## Mode semantics

| Option | Default | Choice |
| --- | --- | --- |
| `mode` | `"auto"` | Use available native support and supported fallbacks. |
| `mode: "require"` | Opt in | Refuse missing required capabilities. Check the operation and containment result too. |
| `mode: "off"` | Opt in | Skip loading. Exercise guarded fallbacks in CI. |
| `probe` on status | False | Read cached status. True attempts loading unless disabled. |

A successful probe confirms only the core binding. Missing capabilities usually
give `helper-unavailable`. Unsupported targets can give `unsupported-platform`.
[Secure reads](secure-file.md) report `permission-unverified` for unavailable
required Windows ACL checks. See [loader configuration and warnings](native-helper.md).

## What needs the native binding

In `off` and missing-binding `auto`, these capabilities are unavailable. Other
APIs keep their guarded fallback; the [delta table](#javascript-fallback-guarantees-and-delta)
describes its strength. Installing a binding does not add support on an excluded
platform or filesystem.

| API or option | Binding requirement without a fallback |
|---|---|
| `Root.move()` with `overwrite: false` (the default); `replaceDirectoryAtomic()` | `helper-unavailable`; atomic no-replace publication cannot use check-then-rename. |
| `stageFileInDirectory()`, `retainSymlinkInDirectory()` | Linux/macOS: `helper-unavailable`; other platforms: `unsupported-platform`. |
| `retainEntryForPublication()` | Linux/macOS/Windows: `helper-unavailable`; other platforms: `unsupported-platform`. |
| `retainFileInDirectory()` | Windows retention only; returns an unsupported admission with `helper-unavailable` rather than throwing. |
| `createPipe()` | Linux/macOS/FreeBSD: `helper-unavailable`; other platforms: `unsupported-platform`. |
| `tryAcquireWriteLease()` | Linux: `helper-unavailable`; other platforms: `unsupported-platform`. |
| `createCloneSource()`; `copyTree()` or `Root.copyIn()` with `clone: "always"` | `helper-unavailable`; synchronous `copyRootFileSync()` / batch copying with `clone: "always"` reports `unsupported-platform`. Ordinary automatic byte copying remains available. |
| `readCloneFileMetadata()`; `inspectDarwinAcl()` | macOS: metadata reading throws `helper-unavailable`; ACL inspection returns `{ kind: "unknown", reason: "helper-unavailable" }`. Elsewhere, they return unsupported/unknown facts. |
| `Root.copyIn()` with `sourceSymlinks: "copy-link"` | macOS/Windows: `helper-unavailable`; Linux/FreeBSD retain the guarded literal-link path. |
| `watch()` with `mode: "events"` | `helper-unavailable`; `mode: "auto"` uses polling. |
| Temp workspace/file helpers with `cleanupSafety: "require-bounded"` | `helper-unavailable`; the default `"compatible"` cleanup remains available. |
| Private creation on macOS | `helper-unavailable` for descriptor ACL admission: `createDirectory[Sync]()` / `createFileSync()` and Root creation with `private: true`, `Root.createJson()` and `Root.ensureRoot()` with `private: true`. |
| Windows test hooks `holdWindowsSharingLock()`, `setWindowsFileAttributes()`, `readWindowsFileExtents()` | Windows: `helper-unavailable`; other platforms: `unsupported-platform`. |

`preserveMetadata: true` does **not** require native support in `auto` or `off`:
see [copy metadata and source links](writing.md#copy-metadata-and-source-links)
for timestamp precision and Windows attribute differences. Archive fallbacks
include bundled WASM, and Windows security fallbacks use the packaged
prebuilt .NET Framework helper; neither requires the optional native binding.

## JavaScript fallback guarantees and delta

Public policy does not change with the selected mechanism: traversal and link
rejection, archive filters/limits/modes, exclusive target creation, source and
target identity fencing, publication cleanup receipts, and secret/lock policy
remain TypeScript-owned. Windows buffered replacement writes with an omitted
`mutationSymlinks` policy retain the existing
[final-link and parent-junction differences](writing.md#windows-link-modes)
between native and legacy JavaScript paths; use explicit `"reject"` for uniform
link rejection. Apart from that legacy compatibility exception, what changes
is the syscall strength or availability:

The table compares underlying mechanisms. On Node, public `Root.open()`,
`Root.read()`, and `Root.openWritable()` use guarded Node file opens and report
`containment: "best-effort"` in every native mode. `require` checks availability
when an operation requests native support; it does not upgrade those results.
See [Root containment guarantees](security-model.md#containment-guarantees-by-platform).

| Capability | Native path | Guarded JavaScript path |
|---|---|---|
| Beneath opens | Linux `openat2` can give `kernel-atomic`. Other routes report `best-effort`. | `best-effort` component and identity checks with no-follow where available. |
| Root mutations | Pinned writes create parents and publish relative to retained descriptors. | A peer can swap a parent after a check, causing an outside effect before detection. No-clobber moves require native support. |
| ZIP/TAR/gzip | Rust streaming decode and fd-relative output creation. | Optional JSZip or bundled WASM TAR into guarded private staging, then the same guarded merge policy. |
| Zstd/bzip2 TAR | Rust streaming decode and fd-relative output creation. | Bundled WASM codecs feed the shared Rust TAR parser, then guarded private staging and the same merge policy; no optional codec dependency. |
| Publication copy | Clone, Linux `copy_file_range`, async native SHA-256. | Exclusive `wx` byte loop and Node SHA-256 with the same content/identity fences. |
| `rename-noreplace` | Atomic platform no-replace rename; Linux `auto` file publication can use identity-checked, non-crash-atomic link/unlink when unsupported. | Unsupported; no emulation by check-then-rename. |
| Windows DACL read | Direct `GetSecurityInfo`; the public facts API exposes ordered basic allow/deny ACE SIDs, masks, and decoded flags without trust policy. Secure-file reads query the borrowed open descriptor and compare its 32-bit volume serial and 64-bit file-index projection with Node's bigint receipt. | The packaged prebuilt .NET Framework helper preserves raw facts and inspects the borrowed descriptor for secure reads, with the same Node identity comparison; its command failures reject. Structured .NET pathname reporting retains its separate compatibility query. |
| Windows private directory | Creation-time protected DACL. | The packaged prebuilt .NET Framework helper applies the protected DACL at creation and retains exact handles through identity validation and failure cleanup. Command failures reject. |

## The beneath model

A trusted directory descriptor is the capability. Native operations accept
that descriptor plus a validated relative path and never reconstruct authority
from a process working directory. Newly created files use exclusive creation,
and TypeScript compares descriptor, pathname, and expected identities before
accepting results.

TypeScript selects trusted roots and enforces policy. The binding supplies
platform operations. Native directory creation checks Root, parent and child
names and exact identities as it descends. Aliases, callbacks, explicit policy,
private creation and older bindings keep their separate checks. Public
`mkdir` and `ensureRoot` return promises but ordinary creation and verification
can run synchronously. Verification and close failures can both surface.

Required writable creation checks capabilities even for existing files.
Existing and raced-in files use guarded Node admission. Missing files and
parents use native creation. See [writable handles](writing.md#openwritable-for-streaming).
Recursive removal preserves exact identities even beyond safe numeric range
and retries ambiguous Windows components. See [Root mutation guarantees](security-model.md#native-root-mutation-capabilities).

### Linux copies

Linux uses descriptor-relative operations and `openat2` with
`RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS` where available. Ordinary file
`clone: "auto"` can recover from `FICLONE` returning `EAGAIN` or `EIO` on
dirty extents. The caller gets a byte copy only after identity-checked removal
of the unpublished clone target. Required clones, ordinary I/O errors,
normalization errors and failed cleanup remain terminal.

### macOS

macOS 15.4+ tries `O_RESOLVE_BENEATH`. Older kernels walk components without
following links and restart allowed links from the pinned root. Both check
`F_GETPATH` afterwards. Directory renames can still race the check.

Clones require an owned, unshared parent and no extended ACL entries there
or on private staging. The writer clears flags, ACLs, extended attributes and
broad mode bits. It verifies mode, owner, flags, ACL and exact identity against
retained and fresh no-follow observations across staging and publication.

Unsupported admission or cloning before payload creation can select ordinary
copying. Once bytes exist, normalization and verification failures give terminal
`EIO` with original detail. Cleanup failures remain secondary. Publication errors
such as `EEXIST` keep their status. See [Darwin ACL facts](platform-capabilities.md).

### Windows

Handle-relative opens refuse reparse traversal. Rename and hardlink stay
relative to retained handles. Private creation retains the new handle for ACL
and name checks and failure cleanup. Admitted absolute paths use extended
length spelling with the same alias and ownership checks. Existing namespace
spellings pass through. Missing or partial host libuv descriptor support gives
`ENOTSUP`. ReFS `copyIn` shares [tree clone mechanics](copy.md#api), keeps
staging cleanup receipts and uses its own metadata policy.

Windows native realpath calls and handle-bound canonical-name checks share one
native resolver. It keeps DOS-name resolution first and uses normalized NT names
on the same handle only after `ERROR_ACCESS_DENIED` in an AppContainer. Ordinary
process errors retain their original code and identity. AppContainer support
requires the addon; native-off or unavailable membership leaves Node EPERM
unchanged without a subprocess probe. Drive-root translation is
uncached and fail-closed; see the [AppContainer limits](permissions.md#advanced-windows-acl-helpers).

## Linux without openat2

Linux kernels before 5.6 and containers whose seccomp policy denies `openat2`
can keep native mode `auto` or `require`. The addon caches one harmless
`openat2(".")` capability probe per process. `ENOSYS`, or `EPERM` on that probe,
selects the native `openat` fallback. An `EPERM`/`EACCES` from an application
operation is still a permission error and never triggers a retry. Install
syscall filters before the first native operation; a later `ENOSYS` fails with
`ENOTSUP`, rather than changing the cached mechanism during a call.

The fallback inspects components with `O_PATH | O_NOFOLLOW`, follows relative
symlink targets using a stack of retained directory descriptors, and rejects
absolute targets or `..` past the retained root with `EXDEV`. It permits at most
40 link expansions (`ELOOP` beyond that limit). Final `O_NOFOLLOW` and exclusive
creation retain their syscall semantics, including opening the link itself with
`O_PATH | O_NOFOLLOW` and creating through a dangling in-root relative link.
Exact device/inode/type identities are checked before and after the final
no-follow open; followed links also retain their descriptors and have their
named identities and target strings rechecked. Detected replacements fail with
`EXDEV`, including changes to directories left behind by a link's `..` target.

The fallback also honors `nosymfollow` mount restrictions on retained links.
Two conservative restrictions remain: the fallback refuses to follow **any
procfs symlink** with `ELOOP`, including ordinary links such as `/proc/mounts`.
Userspace metadata cannot distinguish these from procfs magic links, which
`RESOLVE_NO_MAGICLINKS` must never follow. Opening a final link itself with
`O_PATH | O_NOFOLLOW` remains allowed. In a sticky, world-writable directory,
the fallback refuses all symlink following with `EACCES`, even when the calling
thread or directory owner owns the link, or `fs.protected_symlinks=0`. This
preserves Linux's protected-symlink restriction without assuming the thread's
filesystem UID or treating equal mapped `stat` UIDs as proof of equal kernel
owners (distinct unmapped owners can both appear as the overflow UID).

Public Root policy and canonical-path admission, hardlink rejection, pinned-file checks, and mutation
identity fences remain in place. `openBeneath()` reports `best-effort`: these
identity samples detect replacements but cannot make a multi-component walk
atomic against a hostile process renaming directories between samples. This
is the same documented containment class as the macOS and JavaScript paths;
applications requiring atomic beneath resolution must check the result or use
OS isolation. Rejection after a mutating open does not promise rollback.

Nested no-clobber `Root.move()` admits both parents and first uses
`renameat2(RENAME_NOREPLACE)`. Linux `auto` can fall back through those same
descriptors to identity-checked file link/unlink or directory `renameat`;
the directory fallback can replace an empty directory created concurrently.
See the [move contract](writing.md#fs-move-from-to-options) for identity windows
and partial-state receipts. `require` rejects an unsupported capability.
Turning native mode `off` still disables no-clobber moves.

For regular-file writes with no-clobber publication (including `Root.create()`
and archive file extraction), `auto` removes its identity-checked unpublished
stage and retries through the same guarded JavaScript path as native mode `off`
when Linux rejects `RENAME_NOREPLACE` with `EINVAL`, `ENOSYS`, or unsupported-operation
errno. This is a definite non-publication, not an uncertain remote rename.
Completed streams are replayed from the retained stage descriptor, without
calling their producer again. Unsupported capability is cached by the retained
parent's exact device number in a process-local cache bounded to 128 devices.
Only distinct sibling publication/quarantine/move failures populate that cache; generic
cross-parent moves can also reject directory ancestry after a source swap.
Other devices and replacement writes retain their native route. `require`
cleans the stage and reports `helper-unavailable`, naming the operation and
`renameat2 RENAME_NOREPLACE`. Failed cleanup prevents retry.
Copies explicitly requiring `clone: "always"` also fail closed: the JavaScript
byte-copy path cannot satisfy that requirement.

Private producer workspace promotion likewise uses its existing guarded
JavaScript handoff in `auto`, preserving the completed producer output.
Explicit native-only staged, retained-entry, symlink and directory-replacement
contracts fail closed with the same capability
diagnostic. Compatible temp-workspace cleanup can use its existing guarded
JavaScript quarantine/removal path; `require-bounded` and native `require` refuse
that downgrade. These publication/cleanup owners keep their own recovery
contracts. Regular-file `publishFileExclusive` with `rename-noreplace` also opts
into the retained-parent file-move fallback in Linux `auto`, reporting
`fallback: "link-unlink"`; `require` still refuses. This fallback is not
crash-atomic: see [publication strategies](durability.md#strategies) and partial
failure receipts. The standalone
`movePathWithCopyFallback()` uses guarded replacing rename and its existing
cross-device copy policy, so unsupported no-replace flags do not affect it.

Bounded owned-tree cleanup deliberately has no `openat` fallback:
`RESOLVE_NO_XDEV` rejects bind mounts even when device numbers match, which
ordinary identity checks cannot reproduce. `cleanupSafety: "require-bounded"`
fails before workspace creation with `helper-unavailable`; low-level cleanup
opens report `ENOTSUP`. Compatible cleanup retains its documented behavior.
Low-level `O_TMPFILE` anonymous opens also fail before creation with `ENOTSUP`
in the fallback, because named-entry identity checks cannot verify an unnamed
file. Public staged-write APIs use exclusive named files and remain available.

For tests, set `FS_SAFE_TEST_NO_OPENAT2=1` before starting Node to force the
fallback (including bounded-cleanup refusal). It is read only at the first
capability probe. It has no effect on macOS or Windows.
See [Linux fallback testing](testing.md#linux-openat2-fallback).

## Android arm64 (API 26 and newer)

Android arm64 uses `@openclaw/fs-safe-android-arm64`, built with NDK r30
(30.0.16248370) for API 26. Android never compiles or probes `openat2`: the app
seccomp policy can terminate the process instead of returning an errno. Beneath
opens use the same [guarded component walk](#linux-without-openat2) as Linux
without `openat2`, including no-follow opens, retained components and exact
post-open identity checks. Containment is always `best-effort`; Android never
claims kernel-enforced `RESOLVE_BENEATH`. Bounded native tree cleanup is
unavailable, and strict callers fail closed.

The shared library is aligned for both 4 KiB and 16 KiB page-size devices.
The bionic package supports 4 KiB and 16 KiB pages.

The backend uses bionic rather than glibc or musl. Native watch registration and
directory observations use the process's own `/proc/self/fd` namespace; denial
by SELinux or filesystem policy remains an error or selects the operation's
existing fallback. They do not inspect other processes' procfs entries.
Linux write leases, WSL/DrvFS recovery and Linux UID-map exceptions stay
Linux-only. Filesystem-specific clone/publication allowlists remain unchanged;
f2fs does not gain an unsupported clone or retained-entry publication guarantee.

App-data filesystems can reject hard links with `EACCES`. Sidecar locks retain
their existing exclusive-create fallback and never reclaim an unverifiable
owner. Staged publication uses no-replace rename; operations without the
required native capability retain their documented fallback or refusal.
Missing or unloadable optional packages select guarded JavaScript in `auto`;
`require` reports `helper-unavailable`. No additional environment switch is
needed.

## FreeBSD 14.4 and newer

The FreeBSD x64 and arm64 packages provide native anonymous pipes, descriptor
close and POSIX canonicalization. The larger Linux/macOS/Windows filesystem backend is excluded
from these binaries: its Unix gates contain platform-specific resolver, clone,
copy, observation and cleanup implementations. FreeBSD does not export stubs for
those operations. In `auto`, each operation selects its existing guarded JavaScript
or WASM backend; in `require`, a missing required capability fails with
`helper-unavailable`. Pure JavaScript APIs retain their ordinary behavior.

| Native capability | FreeBSD binding |
|---|---|
| `createPipe`, `closeOwnedFd`, `canonicalizePath` | Implemented; real pipe, descriptor and pathname syscalls |
| Beneath open/create/mkdir/link, replace/no-replace rename and identity-fenced rename | Absent; guarded fallback where supported |
| Directory observations, retained files/symlinks, entry publication, owned-tree and root removal | Absent; guarded fallback or explicit native-only rejection |
| File/tree clone, native copy/hash, archive inspection/extraction and buffer readers | Absent; JavaScript/WASM fallback where supported |
| Native watch | Absent; polling fallback in `auto` |
| Darwin ACL and Windows security/identity methods | Not applicable |

Use `pnpm native:build:freebsd` on FreeBSD. Installed-package coverage includes
npm on both architectures and pnpm on x64 only. No FreeBSD Bun artifact is
qualified. Reopening pipe descriptors under `/dev/fd` requires `fdescfs`.

## Archives

Native extraction streams accepted output relative to private staging
descriptors. Both backends use the same TAR admission rules and TypeScript
policy. Native failures are terminal. See [format support](archive.md#formats-and-backends)
and [framing and limits](archive.md#raw-tar-framing) for portable dependencies,
metadata, decoded budgets and complete-stream validation.

## Publication and hashing

Exclusive publication tries a hardlink, then a copy-on-write clone, Linux
`copy_file_range`, and finally the existing asynchronous JavaScript byte loop.
All routes preserve `wx` semantics and the same source/target identity and
SHA-256 fencing. Native hashing and Linux whole-file copying run on N-API async
workers rather than the JavaScript event loop.

Linux range copying confirms every zero-byte result with a positioned source
read at the current transfer offset, including after earlier calls copied data.
If readable bytes remain, automatic Root copying resumes its byte loop from
that offset; exclusive publication removes its partial target before retrying
the guarded byte-copy fallback. EOF checks preserve descriptor cursors and do
not bypass the byte limit.

`sha256FileSync()` is a synchronous Node implementation in all three modes and
does not load the binding. Use asynchronous `sha256File()` for native hashing
and cancellation that can respond while JavaScript callbacks run.

Native staged buffers up to 64 KiB can write synchronously without an authority
callback. Larger writes, streams, direct publication and assertion-bearing
writes remain asynchronous.

POSIX native pinned writes keep stages at `0600` and apply requested mode
through the owned descriptor after rename and identity verification.
Post-rename chmod, verification and sync failures preserve the published
name and receipt. `SuppressedError` retains operation and disposal failures.
Cleanup checks the retained parent and file but cannot unlink conditionally
on inode. The public stage exposes no descriptor. See [writing](writing.md)
for unreadable modes, exact Windows identity and FUSE exceptions.

Async [workspaces](temp.md) can create an exclusive child relative to the
retained cleanup parent after probing. They retry collisions without adopting
or removing the winner and retain the child through mode and identity checks.

## Loader security

Every operation that has an equivalent safe Node implementation keeps that
guarded JavaScript path. Native loading is lazy; installs do not compile Rust,
run postinstall code, or fetch binaries at runtime. Exact-version optional
packages are filtered by OS, CPU, and Linux libc, so an installation receives
only its matching prebuilt binding. Windows ships both x64 and ARM64 MSVC
bindings; selection follows the Node process architecture. An x64 Node process
on Windows ARM64 uses the x64 binding under emulation.
Load the module outside request and lease scopes. The loader captures the
import context for process-lifetime housekeeping. A first dynamic import inside
a request can retain its `AsyncLocalStorage`. Later calls and callbacks keep
their own context. The config entry defers the shared loader until status
is requested. Only a native operation or explicit probe loads the addon.

Importing fs-safe never executes a child process. Linux libc selection uses
the Node process report, then the ELF `PT_INTERP` field of `process.execPath`,
then conventional musl library filenames. An installed compatibility loader
does not override the running executable's interpreter. If all probes are inconclusive, the
loader conservatively attempts the glibc package and lets normal module loading
fail into `auto` fallback. The loader requires only the package selected from
the detected target; it never probes unrelated packages, downloads code, or
runs a postinstall step. A missing or incompatible binary
selects the guarded fallback in `auto`, throws typed
`helper-unavailable` in `require`, and is never inspected in `off`. Tests reject
`child_process`, `exec`, or `spawn` usage in the loader.
Windows security/private-creation fallbacks emit an actionable, path-free
warning; other fallbacks remain silent. See
[fallback troubleshooting](native-helper.md#troubleshooting-fallback-warnings).

## Windows helper build

Windows security and private creation can use the bundled executable in
`auto` and `off`. Command failures reject. Descriptor queries inspect a
borrowed handle per call without caching or substituting a path. The separate
path-based owner query uses .NET normalization and locality rules. The raw
bridge supports extended paths directly.

`pnpm build:windows-helper` builds the portable security executable with the
.NET 10 LTS SDK pinned by `global.json`, Roslyn deterministic compilation, a fixed
source path map, no debug symbols, AnyCPU and `Prefer32Bit=false`. A checked-in
`asInvoker` manifest keeps the embedded XML identical on Windows and Unix,
where SDK defaults use different line endings. The project
under `native/windows-security-helper/` targets .NET Framework 4.6.2 using
Microsoft's `Microsoft.NETFramework.ReferenceAssemblies` 1.0.3 and its committed
NuGet lock file; builds restore in locked mode. CI compares Ubuntu and Windows
SHA-256 hashes to enforce byte-identical **unsigned** output. Release builds
repeat this comparison before Authenticode signing on an x64 Windows runner.
The signing manifest records that the helper's pre-signing SHA-256 equals both
reproducible build hashes; its signed SHA-256 is checked against the exe inside
the final npm tarball. Timestamped signatures change the distributed bytes, so
rebuilding source is expected to reproduce the unsigned hash, not the signed
file. Both Windows addons and the helper must have a valid, timestamped embedded
signature from OpenClaw Foundation before signed x64/ARM64 runtime tests and
release collection. See [release prerequisites](https://github.com/openclaw/fs-safe/blob/main/RELEASE-PREREQS.md#windows-authenticode-signing-one-time-maintainer-setup)
for setup and the publication-free dry run. The main package includes only
the exe; the three C# source files remain available in the repository. The separate
`windows-owner-query.cs` compatibility query preserves the former PowerShell
query's .NET API sequence, normalization, link behavior, and locality rules;
the raw security bridge remains independent.
The helper targets .NET Framework 4.6.2 for modern `System.IO` paths and uses
CLR v4 APIs without an extra config file. On non-Windows development machines `pnpm build` can skip compilation without
the pinned SDK and reuse an existing copy. Packing requires the executable.

## Anonymous pipes

The lean [`pipe` subpath](pipe.md) creates native-owned anonymous pipes. Linux and
FreeBSD use atomic close-on-exec creation; Darwin reports its non-atomic flag
setup explicitly. Each end must close through its native owner, including when
a Node stream uses it in a Worker.
