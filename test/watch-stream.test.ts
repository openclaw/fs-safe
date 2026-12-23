import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { root } from "../src/root.js";
import { watch, type WatchInvalidation, type WatchSubscription } from "../src/watch.js";
import { useRealTempDirs } from "./helpers/vitest.js";
import type { RootContext } from "../src/root-context.js";
import { getNativeBinding, type NativeBinding } from "../src/native.js";
import { NativeWatchBackend, watchBinding } from "../src/watch-native.js";
import { watchScopes, type WatchSnapshot } from "../src/watch-scan.js";
import { watchStreamPaths } from "../src/watch-stream.js";
import { __setFsSafeTestHooksForTest as hooks } from "../src/test-hooks.js";

const canonical = (name: string) => path.resolve("synthetic-root", name);
const snapshot = (): WatchSnapshot => ({ entries: new Map(), targets: new Map(), directories: new Map(), scanned: 0,
  directoryPaths: new Map(["", "selected", "selected/deep", "other"].map(name => [name, canonical(name)])),
  excludedDirectories: new Map(),
});
it("deduplicates tree anchors and missing-target ancestors without entry parents", () => {
  const result = watchStreamPaths(snapshot(), watchScopes([
    { path: "selected/file", kind: "entry" }, { path: "selected", kind: "tree" },
    { path: "selected/deep", kind: "tree" }, { path: "other/missing/deep", kind: "tree" },
  ]));
  expect(new Set(result.anchors)).toEqual(new Set([canonical("selected"), canonical("other")]));
  expect(watchStreamPaths(snapshot(), watchScopes([{ path: "", kind: "tree" }])).anchors).toEqual([canonical("")]);
  expect(watchStreamPaths(snapshot(), watchScopes([{ path: "other/file", kind: "entry" }])).anchors).toEqual([]);
});
it("chooses no more than eight shallow non-overlapping exclusions", () => {
  const value = snapshot();
  value.excludedDirectories = new Map([
    ["nested", canonical("excluded-0/deep")],
    ...Array.from({ length: 10 }, (_, n) => [`excluded-${n}`, canonical(`excluded-${n}`)] as [string, string]),
  ]);
  expect(watchStreamPaths(value, watchScopes([{ path: "", kind: "tree" }])).exclusions).toEqual(
    Array.from({ length: 8 }, (_, n) => canonical(`excluded-${n}`)),
  );
});

const mac = it.skipIf(process.platform !== "darwin" || !watchBinding("auto"));
let owner: WatchSubscription | undefined;
const { tempRoot } = useRealTempDirs();
afterEach(async () => {
  hooks();
  await owner?.close();
  owner = undefined;
  vi.restoreAllMocks();
});

mac("restarts changed exclusions before a following guarded pass and narrows selected anchors", async () => {
  const directory = await tempRoot("watch-stream-");
  const selected = path.join(directory, "selected");
  await fs.mkdir(selected);
  await fs.writeFile(path.join(selected, "file"), "value");
  const binding = getNativeBinding()!;
  const configure = vi.spyOn(binding, "watchConfigure");
  owner = watch(await root(directory), { mode: "events", scopes: [{ path: "selected", kind: "tree" }],
    exclude: entry => entry.kind === "directory" && entry.path.endsWith("dist"), onInvalidate() {},
  });
  await owner.ready; await owner.reconcile();
  expect(configure.mock.calls.at(-1)?.slice(1)).toEqual([[selected], []]);
  const dist = path.join(selected, "dist");
  await fs.mkdir(dist);
  let configuredPass = false;
  const count = configure.mock.calls.length;
  hooks({ beforeWatchRegistration: () => {
    if (configure.mock.calls.length > count) configuredPass = true;
  } });
  await owner.reconcile(); await owner.reconcile();
  expect(configure.mock.calls.at(-1)?.slice(1)).toEqual([[selected], [dist]]);
  expect(configuredPass).toBe(true);
  await fs.rm(dist, { recursive: true });
  await fs.writeFile(dist, "now a selected file");
  await owner.reconcile();
  expect(configure.mock.calls.at(-1)?.slice(1)).toEqual([[selected], []]);
});

mac.each([false, true])("keeps empty event scopes idle without configuring an empty stream (replacement: %s)", async replacement => {
  const directory = await tempRoot("watch-empty-stream-");
  const binding = getNativeBinding()!;
  const configure = vi.spyOn(binding, "watchConfigure");
  owner = watch(await root(directory), { mode: "events", scopes: replacement ? [{ path: "", kind: "tree" }] : [], onInvalidate() {} });
  await owner.ready;
  if (replacement) await owner.setScopes([]);
  configure.mockClear();
  await owner.reconcile();
  expect(owner.health()).toMatchObject({ mode: "events", state: "ready", directories: 0 });
  expect(configure).not.toHaveBeenCalled();
  expect(binding.watchThreadCount!()).toBe(0);
});

it.each(["linux", "win32"])("does not prepare FSEvents paths on %s", async platform => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  const configure = vi.fn();
  const backend = new NativeWatchBackend({ watchRegister: () => 1, watchConfigure: configure, watchUnregister() {} } as unknown as NativeBinding,
    { rootReal: "/synthetic" } as RootContext, () => {}, 256, false);
  try {
    Object.defineProperty(process, "platform", { value: platform });
    const snapshot = { get directoryPaths() { throw new Error("FSEvents path preparation"); } } as WatchSnapshot;
    expect(await backend.configure(snapshot, [{ path: "tree", kind: "tree", depth: 8 }])).toBe(false);
    expect(configure).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, "platform", original);
    backend.close();
  }
});

mac("keeps entry anchors out of the recursive stream in mixed subscriptions", async () => {
  const dir = await tempRoot("watch-entry-macos-");
  await fs.mkdir(path.join(dir, "tree"));
  await fs.writeFile(path.join(dir, "entry"), "selected");
  const configure = vi.spyOn(getNativeBinding()!, "watchConfigure");
  owner = watch(await root(dir), { mode: "events", scopes: [{ path: "entry", kind: "entry" }, { path: "tree", kind: "tree", depth: 0 }], onInvalidate() {} });
  await owner.ready; await owner.reconcile();
  // Depth-zero trees keep their existing FSEvents parent anchor semantics.
  expect(configure.mock.calls.at(-1)?.[1]).toEqual([dir]);
  await owner.setScopes([{ path: "entry", kind: "entry" }, { path: "tree", kind: "tree", depth: 1 }]);
  await owner.reconcile();
  expect(configure.mock.calls.at(-1)?.[1]).toEqual([path.join(dir, "tree")]);
  configure.mockClear();
  await owner.setScopes([{ path: "entry", kind: "entry" }]); await owner.reconcile();
  expect(configure).not.toHaveBeenCalled();
  expect(owner.health().directories).toBe(2);
});
mac("re-arms missing nested entries and excludes child-only changes to directory entries", async () => {
  const dir = await tempRoot("watch-entry-macos-");
  const hints: WatchInvalidation[] = [];
  owner = watch(await root(dir), { mode: "events", intervalMs: 60_000, scopes: [{ path: "parent/entry", kind: "entry" }], onInvalidate: hint => { hints.push(hint); } });
  await owner.ready; await owner.reconcile();
  expect(owner.health().directories).toBe(1);
  await fs.mkdir(path.join(dir, "parent/entry"), { recursive: true });
  await vi.waitFor(() => expect(hints.some(hint => hint.changes?.some(change => change.path === "parent/entry"))).toBe(true), { timeout: 5000 });
  await owner.reconcile();
  expect(owner.health().directories).toBe(2);
  hints.length = 0;
  await fs.writeFile(path.join(dir, "parent/entry/child"), "not selected");
  await owner.reconcile(); await new Promise(resolve => setTimeout(resolve, 100));
  expect(hints).toEqual([]);
});
mac("fails descriptor exhaustion without silently dropping coverage", async () => {
  const dir = await tempRoot("watch-entry-macos-");
  vi.spyOn(getNativeBinding()!, "watchEntries").mockImplementation(() => { throw Object.assign(new Error("open kqueue descriptor: too many open files"), { code: "EMFILE" }); });
  owner = watch(await root(dir), { mode: "auto", scopes: [{ path: "entry", kind: "entry" }], onInvalidate() {} });
  await expect(owner.ready).rejects.toMatchObject({ code: "helper-failed", details: { code: "EMFILE" } });
  expect(owner.health()).toMatchObject({ mode: "events", state: "unavailable" });
});
