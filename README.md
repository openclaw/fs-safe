# 🛡️ @openclaw/fs-safe

![fs-safe banner](docs/assets/readme-banner.jpg)

[![npm](https://img.shields.io/npm/v/@openclaw/fs-safe.svg?color=10b981&label=npm)](https://www.npmjs.com/package/@openclaw/fs-safe)
[![ci](https://github.com/openclaw/fs-safe/actions/workflows/ci.yml/badge.svg)](https://github.com/openclaw/fs-safe/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/@openclaw/fs-safe.svg?color=10b981)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@openclaw/fs-safe.svg?color=10b981)](LICENSE)
[![docs](https://img.shields.io/badge/docs-fs--safe.io-10b981)](https://fs-safe.io)

Use `root()` when trusted Node.js code reads or writes files named by a caller.
Choose an existing directory you trust. The returned handle checks paths against
that directory and verifies file identity during I/O.

## Install

```sh
pnpm add @openclaw/fs-safe
```

Use Node.js 22 or newer with ESM. See [installation](docs/install.md) for
[Bun requirements](docs/install.md#bun-runtime), platform support, and optional
native packages.

## Quick start

```ts
import { FsSafeError, root } from "@openclaw/fs-safe";

const workspace = await root("/srv/workspace");
await workspace.write("notes/today.txt", "hello\n");
console.log(await workspace.readText("notes/today.txt"));

try {
  await workspace.write("../escape.txt", "x");
} catch (error) {
  if (!(error instanceof FsSafeError) || error.code !== "outside-workspace") {
    throw error;
  }
  console.log("Rejected a path outside the workspace");
}
```

By default, `write()` creates missing parents and replaces existing files.
Use `create()` to refuse replacement. Buffered reads reject symlinks and
multiply linked files by default and enforce a 16 MiB limit. When you use
`open()` for streaming, you own the handle and the byte budget.

## Security model

A path check cannot reserve a file for later use. Perform the read or write
through the [Root handle](docs/root.md). Its public read and open results
report `best-effort` containment. Linux `openat2` can enforce containment
atomically for a native lookup. That guarantee covers only that lookup.

Use OS isolation against hostile processes. A concurrent directory swap can
redirect a JavaScript pathname mutation before a post-check detects it.
[Native mode](docs/native-helper.md) defaults to `auto`. Selecting `require`
refuses missing native capabilities where documented. Review the
[operation and platform guarantees](docs/security-model.md) before relying on
a particular mechanism. Your application still owns authorization and content
validation.

## Documentation

Start with the [quickstart](docs/quickstart.md) or browse [fs-safe.io](https://fs-safe.io).

| Task | Guide |
|---|---|
| Read, write, or enumerate files | [Reading](docs/reading.md), [Writing](docs/writing.md), [Walking](docs/walk.md) |
| Publish files and handle failures | [Atomic writes](docs/atomic.md), [Durability](docs/durability.md), [Errors](docs/errors.md) |
| Coordinate updates to state | [File stores](docs/file-store.md), [JSON stores](docs/json-store.md), [File locks](docs/sidecar-lock.md) |
| Handle external data | [Archive extraction](docs/archive.md), [External outputs](docs/output.md), [Temp workspaces](docs/temp.md) |
| Read credentials | [Secret files](docs/secret-file.md), [Secure absolute reads](docs/secure-file.md) |
| Look up an import | [Subpath exports](docs/install.md#subpath-exports), [Public API](docs/public-api.md) |

Report security issues [privately](SECURITY.md). Licensed under [MIT](LICENSE).
