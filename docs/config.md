---
title: Config
description: "Configure native loading and file lock defaults."
---

# `@openclaw/fs-safe/config`

Configure native loading and file lock defaults at startup. Settings belong
to the loaded module instance. Configure each Worker and each separately
loaded copy of the package that needs the same policy.

```ts
import {
  configureFsSafeNative,
  configureFsSafeLocks,
  getFsSafeNativeConfig,
  getFsSafeNativeStatus,
  getFsSafeLockConfig,
  type FsSafeLockConfig,
  type FsSafeNativeConfig,
  type FsSafeNativeMode,
  type FsSafeNativeStatus,
  type FsSafeNativeStatusReason,
} from "@openclaw/fs-safe/config";
```

These functions are also re-exported from the main entry point. Prefer the subpath when you only need helper configuration and want the smallest import surface.

## `configureFsSafeNative(config)`

```ts
declare function configureFsSafeNative(config: Partial<FsSafeNativeConfig>): void;

type FsSafeNativeConfig = {
  mode: FsSafeNativeMode;
};

type FsSafeNativeMode = "auto" | "off" | "require";
```

Choose a [native mode](native-helper.md#modes) before the first operation.
The default is `auto`. A mode change does not clear the cached load result.

## `getFsSafeNativeConfig()`

```ts
declare function getFsSafeNativeConfig(): FsSafeNativeConfig;
```

Return the effective configuration: programmatic overrides win, then env vars, then the package default (`auto`).
If only a removed Python-mode variable is configured, configuration reads and
native operations throw an actionable migration error instead of using the default.

## `getFsSafeNativeStatus(options?)`

```ts
declare function getFsSafeNativeStatus(options?: { probe?: boolean }): Promise<FsSafeNativeStatus>;

type FsSafeNativeStatusReason =
  | "not-probed" | "loaded" | "disabled" | "unsupported-target"
  | "package-missing" | "load-failed" | "capability-missing";

type FsSafeNativeStatus = {
  mode: FsSafeNativeMode;
  modeSource: "programmatic configuration" | "FS_SAFE_NATIVE_MODE" | "OPENCLAW_FS_SAFE_NATIVE_MODE" | "default";
  reason: FsSafeNativeStatusReason;
  loaded: boolean;
  target: string;
  packageName?: string;
  packageVersion?: string;
  loadErrorCode?: string;
  guidance?: string;
};
```

| Field | Meaning |
|---|---|
| `mode` | Effective `auto`, `off`, or `require` policy. |
| `modeSource` | The winning programmatic setting, environment variable **name**, or default. |
| `reason` | Cached loader outcome; `not-probed` until a load is attempted, unless the effective mode is `off` (`disabled`). |
| `loaded` | `true` exactly when `reason` is `loaded`. This confirms the loader's core capability check, not every operation's capabilities or kernel-atomic behavior. |
| `target` | Runtime platform/architecture/libc, such as `win32-x64-msvc` or `linux-x64-gnu`; also supplied for unsupported targets. |
| `packageName` | Expected native platform package; absent for unsupported targets. |
| `packageVersion` | Exact pinned version when the platform package and fs-safe's manifest are available. |
| `loadErrorCode` | Present only for `load-failed`: an allowlisted loader code, or `UNKNOWN`. |
| `guidance` | Cause-specific next steps, shared with fallback warnings; absent for `not-probed` and `loaded`. |

The function returns a promise and loads its status module on the first call,
keeping the `config` import lightweight. The default, `{ probe: false }`, reads
the cached outcome without loading the addon. `{ probe: true }` attempts the same
lazy load as a native operation, unless
the mode is `off`. It never changes the configured mode or performs filesystem
mutations. Failed loads are reported even in `require` mode, without throwing.
`package-missing` identifies an unresolved platform package; a missing dependency
inside an installed package is `load-failed`. `capability-missing` means the
loader's core required capability is absent. Individual operations can still
lack capabilities when this API reports `loaded`.

Standalone ESM bundles loaded from data URLs have no package directory. On a
supported target a probe reports `load-failed` with the expected package name
and no version. In `auto` mode, reads can use the guarded JavaScript fallback.
In `require` mode, operations that need the addon fail with `helper-unavailable`.

For a doctor or startup health check:

```ts
import { getFsSafeNativeStatus } from "@openclaw/fs-safe/config";

const native = await getFsSafeNativeStatus({ probe: true });
if (native.loaded) {
  console.log(`Native filesystem support loaded for ${native.target}`);
} else {
  console.log(`Native filesystem support: ${native.reason}`);
  if (native.guidance) console.log(native.guidance);
}
```

Status is per module instance. A real Worker has its own configuration, loader
cache, and status; checking the main thread does not probe its Workers. Restart
the process or Worker after repairing an installation: successes and failures
are cached, and neither repeated probes nor mode changes retry a failed load.
No field contains filesystem paths, raw native error messages, or environment
variable values. See [fallback troubleshooting](native-helper.md#troubleshooting-fallback-warnings)
for the individual causes and next steps.

## `configureFsSafeLocks(config)`

```ts
declare function configureFsSafeLocks(config: Partial<FsSafeLockConfig>): void;

type FsSafeLockConfig = {
  staleRecovery: "fail-closed" | "remove-if-unchanged";
  staleMs?: number;
  timeoutMs?: number;
  retry?: FileLockRetryOptions;
};
```

Set defaults for [sidecar locks](sidecar-lock.md). JSON stores capture these
defaults at construction only when `lock: true` or a lock options object enables
[locking](json-store.md#locking).

`staleRecovery` defaults to `"fail-closed"`. The opt-in `"remove-if-unchanged"` mode requires caller approval and serializes the final snapshot check and unlink with an exclusive `.reclaim` guard. A reclaim guard left by a killed reclaimer fails closed and requires externally coordinated cleanup.
`staleMs` must be non-negative and not `NaN`; `Infinity` disables age-based staleness.

For a daemon that should wait briefly for normal contention but never delete a
stale owner without per-lock approval:

```ts
configureFsSafeLocks({
  staleRecovery: "fail-closed",
  staleMs: 2 * 60_000,
  timeoutMs: 15_000,
  retry: { retries: 30, minTimeout: 50, maxTimeout: 1_000, randomize: true },
});
```

These defaults apply to both `acquireFileLock()` / `withFileLock()` and
`acquireFileLockSync()` / `withFileLockSync()`. Each acquisition resolves
`retry`, `staleMs`, `staleRecovery`, and `timeoutMs` from the per-call option
first, then the configured defaults, then the package default. Explicit zero
values are preserved. A per-call `retry` object replaces the configured object
as a whole; omitted retry fields use package defaults, not configured fields.

Individual lock calls can override any default. Switching the configured stale
recovery mode does not provide the application-owned liveness proof required
by `shouldRemoveStaleLock`.

## `getFsSafeLockConfig()`

```ts
declare function getFsSafeLockConfig(): FsSafeLockConfig;
```

Return the current sidecar lock defaults.

## Environment variables

A programmatic mode wins. Otherwise fs-safe takes the first recognized
value from `FS_SAFE_NATIVE_MODE`, then `OPENCLAW_FS_SAFE_NATIVE_MODE`.
It trims whitespace and ignores case.

| Mode | Accepted environment values |
|---|---|
| `auto` | `auto`, `true`, `on`, `1` |
| `off` | `off`, `false`, `never`, `0` |
| `require` | `require`, `required` |

### Removed Python-helper configuration

If neither source supplies a valid mode, fs-safe checks for leftover
Python-mode variables. Their presence raises a
[migration error](native-helper.md#migration-from-the-python-helper).
With no legacy settings, the default is `auto`.
