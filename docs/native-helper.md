---
title: Native helper policy
description: "How fs-safe loads its platform-specific native filesystem primitives and how auto, require, and off affect guarded fallbacks."
---

# Native helper policy

The loader uses the [platform package](install.md#supported-native-platforms)
selected at installation. Configure one mode at startup, either in code or
through [environment variables](config.md#environment-variables).

```ts
import { configureFsSafeNative } from "@openclaw/fs-safe/config";

configureFsSafeNative({ mode: "require" });
```

## Modes

| Mode | Behavior |
|---|---|
| `auto` | Default. Prefer native primitives when the current platform package loads; otherwise use supported fallbacks and reject native-only operations. |
| `off` | Do not load a native package. Use supported fallbacks and reject native-only operations deterministically. |
| `require` | Refuse missing required capabilities. Most operations report `helper-unavailable`. [Secure reads](secure-file.md) report `permission-unverified` when required Windows ACL inspection is unavailable. |

A loaded binding may provide only a subset of operations. Check the
[native requirements](native.md#what-needs-the-native-binding) for each API.
[Archive operations](archive.md) and [Windows security checks](install.md#windows-security-fallback)
can use a supported fallback when a required capability is absent in `auto`.
An error from an available native method is terminal for those operations.

See [Bun runtime requirements](install.md#bun-runtime) for canonicalization.

## Runtime health checks

Probe the loader in each Worker that needs native support.

```ts
import { getFsSafeNativeStatus } from "@openclaw/fs-safe/config";

const status = await getFsSafeNativeStatus({ probe: true });
console.log(status.loaded ? "Native helper active" : `Native helper: ${status.reason}`);
if (status.guidance) console.log(status.guidance);
```

Without `probe: true`, the call reads the cached result. Mode `off` reports
`disabled` without loading the addon. A successful probe confirms the core
binding only. Consult the [status fields](config.md#getfssafenativestatus-options)
and [operation requirements](native.md#what-needs-the-native-binding).

## Troubleshooting fallback warnings

Windows security and private-creation fallbacks emit `FS_SAFE_NATIVE_FALLBACK`
once per feature per module instance, including in Workers.
Warnings identify the reason and, on supported targets, the expected platform
package and its exact version from fs-safe's manifest. They omit caller paths
and raw loader error messages. Other guarded fallbacks, including Linux/macOS
operations, do not currently emit this warning.

| Reason | Next step |
|---|---|
| `package-missing` | Reinstall with optional dependencies included: npm `--include=optional`, or pnpm without `--no-optional` / `optional=false`. Check that the lockfile and registry mirror include the named package at the exact version. Install for the deployed Node architecture and Linux libc. |
| `disabled` | The warning names the effective source: programmatic configuration, `FS_SAFE_NATIVE_MODE`, or `OPENCLAW_FS_SAFE_NATIVE_MODE`. If native loading is intended, set that source to `auto` or `require`. Programmatic configuration takes precedence, then `FS_SAFE_NATIVE_MODE`, then `OPENCLAW_FS_SAFE_NATIVE_MODE`. Keep intentional `off` settings for isolated runtimes. |
| `unsupported-target` | Portable mode is expected on this platform/architecture/libc target; no matching native package is published. Native-only operations remain unavailable. |
| `load-failed` | Check Node architecture, Linux libc compatibility, and OS code-integrity policy. A missing dependency inside an installed platform package is also a load failure. Reinstalling identical bytes may not help; resolve compatibility or approved signing/policy requirements without disabling security controls. |
| `capability-missing` | Use matching fs-safe and platform-package versions. A loaded binding may intentionally provide a platform-specific subset; see the [FreeBSD capabilities](native.md#freebsd-14-4-and-newer). |

Restart the process or Worker after repairing an installation: failed loads are
cached. These diagnostics do not change `auto`, `off`, or `require` behavior,
and a loaded addon does not imply that every operation is kernel-atomic.

## Descriptor lifetime

Native-created descriptors retain their originating native close operation through
normal and error cleanup, including later mode changes. Node-created roots and
directory handles keep Node's close operation, and borrowed handles keep their
caller-owned lifetime. This preserves Node worker-thread descriptor tracking
without unmanaged-descriptor warnings. A helper missing native close support is
unavailable before descriptor allocation.

Close retained native resources and let in-flight operations finish before
forcibly terminating a worker. Native-created descriptors are not registered
with Node's automatic worker-exit cleanup; `Worker.terminate()` can leave them
open until process exit. The native close operation handles explicit cleanup,
not forced worker termination.

Temp workspaces have an independent `cleanupSafety` policy: `"compatible"`
can use guarded JavaScript cleanup even in native `require` mode;
`"require-bounded"` rejects before child creation without the required cleanup
capabilities. See the [temp workspace contract](temp.md#private-temp-workspaces).
[Retained-directory staging](staged-file.md) requires native support on Linux/macOS
and is unsupported on Windows.

## Native boundary

The internal Darwin descriptor ACL inspector requires its matching native
capability in both `auto` and `require`; `off`, a missing package, or an older
binding without `inspectDarwinAcl` rejects with `helper-unavailable`. Inspection
failure or malformed facts reject with `permission-unverified`; there is no
mode-bit or pathname fallback for this capability. See
[Darwin clone normalization](native.md#the-beneath-model) for descriptor-bound
admission and terminal errors after a clone payload exists.

The [native architecture](native.md#the-beneath-model) describes the system
calls behind each operation. TypeScript owns the policies, budgets, and
fallback decisions.

Linux root lookups reject negative descriptor sentinels before borrowing a handle or resolving a relative path; they never substitute the process working directory for an admitted root. Public Root operations already supply retained, admitted handles.

On Linux and macOS, native asynchronous file-copy admission rejects negative source and parent descriptors before creating a stage, preserving source-before-parent error ordering. Callers must keep nonnegative source and parent descriptors open until the operation settles.

Low-level Unix query, hash, copy, clone, staging, and owned-tree cleanup calls also reject negative descriptors before using them, preserving each operation's path-validation, cancellation, and cleanup order. Descriptor-relative mutations never accept a working-directory sentinel as a retained capability. On modern macOS, beneath opens reject negative roots with `EBADF` before calling `openat`, rather than returning `EIO` after an OS failure or working-directory operation. This check does not establish the validity of arbitrary nonnegative integers: callers must supply live descriptors and retain them until synchronous calls return or asynchronous operations settle.

`replaceDirectoryAtomic()` requires `renameNoReplaceWithIdentity` before it
creates a missing target parent. On POSIX the dedicated entry point keeps the
existing pre-dispatch exact receipt fence but dispatches direct-child names
through the retained parents without another receipt, duplicate, reopen, or
macOS `F_GETPATH`; the documented final source-name substitution window remains
there. Deeper names retain guarded parent traversal.

No-clobber `Root.move()` requires descriptor-relative parent admission. On Linux,
`auto` can use identity-checked link/unlink for files or plain descriptor-relative
rename for directories when `RENAME_NOREPLACE` is unsupported. Directory fallback
can replace an empty directory created concurrently; `require` stays strict.
See the [move contract](writing.md#fs-move-from-to-options) and the
[fallback contract](native.md#javascript-fallback-guarantees-and-delta).

Guarded JavaScript mutations can have out-of-root effects before a post-check
detects a hostile parent swap. Native `require` does not require a kernel-atomic
resolver: inspect the operation's `containment` and use OS isolation for hostile
concurrent actors. The [security model](security-model.md#native-root-mutation-capabilities)
is authoritative for operation and platform guarantees.

### Retained existing Windows file

The Windows native addon supports the public
[`retainFileInDirectory`](retained-file.md) lifecycle on fixed local NTFS.
Private native handles, exact identity/generation checks, writable-section
admission and explicit close results stay behind that public API. Older helpers
without this capability are unsupported; there is no pathname deletion fallback.
No Windows namespace persistence barrier is provided.

## Migration from the Python helper

The Python configuration bridge was removed in 0.23.0. Since 0.26.7, a remaining
`FS_SAFE_PYTHON_MODE` or `OPENCLAW_FS_SAFE_PYTHON_MODE` raises a migration
error when no explicit native policy is selected; it never silently selects `auto`.
Replace either variable with its corresponding `NATIVE_MODE` name and preserve
the value (`require` → `require`, `off` → `off`, `auto` → `auto`), or call
`configureFsSafeNative()` explicitly before using fs-safe. Follow the
[0.5 migration checklist](migrating-to-0.5.md#2-replace-python-helper-configuration)
for the removed settings and current precedence.

## Related pages

- [Native architecture](native.md)
- [Migration to platform packages](migrating-to-0.6.md)
