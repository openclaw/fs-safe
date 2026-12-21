---
title: Overview
permalink: /
description: "Capability-style filesystem roots for Node.js apps that handle untrusted relative paths."
---

# fs-safe

Use `root()` to handle caller-supplied paths under an existing directory you trust.
For example, an upload service can accept a relative filename and limit the
number of bytes it reads.

```ts
import { root } from "@openclaw/fs-safe";

const uploads = await root("/srv/uploads", { maxBytes: 1024 * 1024 });
const bytes = await uploads.readBytes("inbox/photo.jpg");
```

The handle checks the root and opened file identities during the read. A
separate path check cannot guarantee what a later open will find. See the
[security model](security-model.md) for race limits, including when you need
OS isolation against hostile processes.

## Start here

- [Install the package](install.md) and [try the Root API](quickstart.md).
- [Choose a native mode](native-helper.md) and [check the installed binding](config.md#getfssafenativestatus-options).
- Find a [package subpath](install.md#subpath-exports), [public export](public-api.md), or [error code](errors.md).

## Choose a guide

| Task | Guides |
|---|---|
| Handle files in a workspace | [Root](root.md), [Reading](reading.md), [Writing](writing.md), [Directory walking](walk.md) |
| Publish a replacement | [Atomic writes](atomic.md), [Directory durability](durability.md) |
| Store application state | [JSON files](json.md), [Stores](store.md), [File locks](sidecar-lock.md) |
| Process external files | [Archives](archive.md), [Temp workspaces](temp.md), [External outputs](output.md) |
| Protect credentials | [Secret files](secret-file.md), [Permissions](permissions.md) |

For upgrades, see the [changelog](https://github.com/openclaw/fs-safe/blob/main/CHANGELOG.md)
and the migration guides for [0.5](migrating-to-0.5.md) and [0.6](migrating-to-0.6.md).
