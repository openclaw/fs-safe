import fs from "node:fs/promises";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { root } from "../src/root.js";
import { mockWatchHints } from "./helpers/watch-hints.js";
import type { NativeWatchBatch } from "../src/watch-native.js";
import * as aliases from "../src/watch-hints.js";
import * as scan from "../src/watch-scan.js";
import { fileSymlinkOrSkip } from "./helpers/file-symlink.js";
import { __setFsSafeTestHooksForTest as hooks } from "../src/test-hooks.js";
import { watch, type WatchInvalidation, type WatchOptions, type WatchSubscription } from "../src/watch.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const database = path.join("notes", "a", "state.sqlite");
const note = path.join("notes", "a", "note.md");
const distant = path.join("notes", "b", "note.md");
const linked = path.join("notes", "b", "linked.md");
let directory: string, owner: WatchSubscription | undefined, emit: (batch: NativeWatchBatch) => void;
let values: WatchInvalidation[];
const absolute = (name: string) => path.join(directory, name);
const hint = (name: string, event: "change" | "rename" = "change") => ({ directory: path.dirname(name), name: path.basename(name), event });
const batch = (...hints: NativeWatchBatch["hints"]): NativeWatchBatch => ({ hints, overflow: false });
const changes = () => values.flatMap(value => value.changes ?? []);

beforeEach(async () => {
  directory = await tempRoot("watch-excluded-hints-"); values = [];
  for (const name of [database, note, distant]) {
    await fs.mkdir(path.dirname(absolute(name)), { recursive: true });
    await fs.writeFile(absolute(name), "before");
  }
  mockWatchHints(callback => { emit = callback; });
});
afterEach(async () => { hooks(); await owner?.close(); owner = undefined; vi.restoreAllMocks(); });

async function start(options: Partial<WatchOptions> = {}) {
  owner = watch(await root(directory), { mode: "events", scopes: [{ path: "notes", kind: "tree" }], intervalMs: 60_000,
    exclude: entry => entry.path === database, onInvalidate(value) { values.push(value); }, ...options,
  });
  await owner.ready; await immediate(); values.length = 0;
  const passes = vi.spyOn(scan, "scanWatch"), admissions = vi.spyOn(aliases, "admittedNativeChanges");
  return { passes, fullPasses: () => passes.mock.calls.filter(([, scopes]) => scopes.every(scope => scope.depth! > 1)).length,
    async deliver(value: NativeWatchBatch) {
      const settled = admissions.mock.results.length;
      emit(value);
      await expect.poll(() => admissions.mock.results.length, { timeout: 3000, interval: 10 }).toBeGreaterThan(settled);
      await Promise.all(admissions.mock.results.map(result => result.value));
      await expect.poll(() => owner!.health().state).toBe("ready");
      await immediate();
    } };
}

it.each(["open and close", "write", "metadata"])("does not scan after %s activity on an excluded file", async operation => {
  const { passes, deliver } = await start();
  for (let n = 0; n < 3; n++) {
    if (operation === "write") await fs.appendFile(absolute(database), "row");
    else if (operation === "metadata") await fs.utimes(absolute(database), n, n);
    else await (await fs.open(absolute(database), "r+")).close();
    await deliver(batch(hint(database)));
  }
  expect(passes).not.toHaveBeenCalled(); expect(values).toEqual([]);
});

it("calls an exclusion method with the scan budgets as its receiver, for scans, events and periodic checks", async () => {
  const exclude = vi.fn(function (this: { maxEntries: number }, entry: { path: string }) { return this.maxEntries === 1000 && entry.path === database; });
  const { passes, deliver } = await start({ exclude, maxEntries: 1000, intervalMs: 200 });
  await deliver(batch(hint(database)));
  expect(passes).not.toHaveBeenCalled();
  const calls = exclude.mock.calls.length;
  await expect.poll(() => exclude.mock.calls.length, { timeout: 3000 }).toBeGreaterThan(calls);
  expect(exclude.mock.results.every(result => result.type === "return")).toBe(true);
  expect(owner!.health().state).toBe("ready");
});

it("rescans only the affected directory when excluded activity shares a batch with a selected edit", async () => {
  const { passes, fullPasses, deliver } = await start();
  await fs.appendFile(absolute(database), "row");
  await fs.writeFile(absolute(note), "selected edit");
  await deliver(batch(hint(database), hint(note)));
  expect(values).toEqual([{ reason: "event", changes: [{ path: note, type: "content" }] }]);
  expect(passes).toHaveBeenCalledTimes(1); expect(fullPasses()).toBe(0);
});

it.each([false, true])("observes a selected file written through an excluded hard link (linked after baseline: %s)", async afterBaseline => {
  if (!afterBaseline) await fs.link(absolute(database), absolute(linked));
  const { fullPasses, deliver } = await start();
  if (afterBaseline) await fs.link(absolute(database), absolute(linked));
  await fs.writeFile(absolute(database), "selected data changed through the excluded name");
  await deliver(batch(hint(database)));
  expect(fullPasses()).toBe(1);
  expect(changes()).toEqual([{ path: linked, type: afterBaseline ? "structural" : "content" }]);
});

it("observes a hard-link write that lands during a pass started before the link was known", async () => {
  let writeDuringScan = false;
  await start({ exclude(entry) {
    if (writeDuringScan && entry.path === linked) {
      writeDuringScan = false;
      writeFileSync(absolute(database), "write after the linked name's metadata observation");
      emit(batch(hint(database)));
    }
    return entry.path === database;
  } });
  await fs.link(absolute(database), absolute(linked));
  writeDuringScan = true;
  emit(batch(hint(linked, "rename")));
  await expect.poll(changes).toContainEqual({ path: linked, type: "content" });
});

it("observes a hard-link write after the excluded name is replaced by a single-link file", async () => {
  const { fullPasses, deliver } = await start();
  await fs.link(absolute(database), absolute(linked));
  await fs.writeFile(absolute(database), "written through the excluded name");
  await fs.writeFile(absolute("replacement"), "unrelated inode");
  await fs.rename(absolute("replacement"), absolute(database));
  await deliver(batch(hint(database)));
  expect(fullPasses()).toBe(1);
  expect(changes()).toEqual([{ path: linked, type: "structural" }]);
});

it("observes a hard-link write after the selected name is replaced", async () => {
  await fs.link(absolute(database), absolute(note + ".link"));
  await fs.link(absolute(database), absolute(linked));
  const { fullPasses, deliver } = await start();
  await fs.writeFile(absolute(database), "written through the excluded name");
  await fs.unlink(absolute(note + ".link")); await fs.unlink(absolute(linked));
  await deliver(batch(hint(database)));
  expect(fullPasses()).toBe(1);
  expect(changes()).toHaveLength(2);
});

it.for(["missing", "directory", "symlink"])("reconciles an excluded file that became a %s", async (kind, context) => {
  const { fullPasses, deliver } = await start({ exclude: entry => entry.path === database && entry.kind === "file" });
  await fs.unlink(absolute(database));
  if (kind === "directory") { await fs.mkdir(absolute(database)); await fs.writeFile(absolute(path.join(database, "child")), "selected"); }
  else if (kind === "symlink") await fileSymlinkOrSkip(absolute(note), absolute(database), context);
  await deliver(batch(hint(database)));
  expect(fullPasses()).toBe(1);
  expect(changes().map(change => change.path)).toEqual(kind === "missing" ? [] : kind === "symlink" ? [database]
    : expect.arrayContaining([database, path.join(database, "child")]));
});

it.each(["rename alone", "rename before change", "change before rename"])("keeps a full pass for %s on an excluded file", async order => {
  const { fullPasses, deliver } = await start();
  await fs.writeFile(absolute(distant), "unhinted edit");
  const rename = hint(database, "rename"), change = hint(database);
  await deliver(batch(...order === "rename alone" ? [rename] : order === "rename before change" ? [rename, change] : [change, rename]));
  expect(fullPasses()).toBe(1);
  expect(changes()).toEqual([{ path: distant, type: "content" }]);
});

it("reconciles an excluded file when its own exclusion changes with its content", async () => {
  let hidden = true;
  const { fullPasses, deliver } = await start({ exclude: entry => entry.path === database && hidden });
  await fs.writeFile(absolute(database), "now selected"); hidden = false;
  await deliver(batch(hint(database)));
  expect(fullPasses()).toBe(1);
  expect(changes()).toEqual([{ path: database, type: "structural" }]);
});

it("falls back to a full pass without losing selected detail when many excluded files change", async () => {
  const names = ["one", "two", "three"].map(name => path.join("notes", "a", `${name}.sqlite`));
  for (const name of names) await fs.writeFile(absolute(name), "before");
  const { fullPasses, deliver } = await start({ maxPendingPaths: 2, exclude: entry => entry.path.endsWith(".sqlite") });
  await fs.writeFile(absolute(note), "selected edit");
  await deliver(batch(...names.map(name => hint(name)), hint(note)));
  expect(fullPasses()).toBe(1);
  expect(values).toEqual([{ reason: "event", changes: [{ path: note, type: "content" }] }]);
});

it("observes a selected entry through its excluded spelling alias", async context => {
  const alias = path.join("notes", "a", "STATE.sqlite");
  if (!await fs.lstat(absolute(alias)).catch(() => undefined)) { context.skip("case-sensitive fixture"); return; }
  const { fullPasses, deliver } = await start({ scopes: [{ path: "notes", kind: "tree" }, { path: alias, kind: "entry" }] });
  await fs.writeFile(absolute(database), "changed through the excluded spelling");
  await deliver(batch(hint(database)));
  expect(fullPasses()).toBeGreaterThan(0);
  expect(changes()).toEqual([{ path: alias, type: "content" }]);
});

const scoped: WatchOptions["scopes"] = [{ path: "notes", kind: "tree" }, { path: database, kind: "entry" }];

it.each([
  ["a tree and an entry scope", scoped, database],
  ["only an entry scope", scoped.slice(1), database],
  ["a tree scope on the file itself", [{ path: database, kind: "tree" }] as const, database],
  ["an entry scope, for a sibling's activity", scoped.slice(1), note],
])("does not scan when %s names an excluded file", async (_, scopes, active) => {
  const { passes, deliver } = await start({ scopes });
  for (let n = 0; n < 3; n++) {
    await (await fs.open(absolute(active), "r+")).close();
    await deliver(batch(hint(active)));
  }
  expect(passes).not.toHaveBeenCalled(); expect(values).toEqual([]);
});

it.each(["replaced", "hard-linked", "no longer excluded", "created after the scan"])("keeps a full pass when a scoped excluded file is %s", async state => {
  let hidden = true;
  if (state === "created after the scan") await fs.unlink(absolute(database));
  const { fullPasses, deliver } = await start({ scopes: scoped, exclude: entry => entry.path === database && hidden });
  if (state === "replaced") {
    await fs.writeFile(absolute("replacement"), "unrelated inode");
    await fs.rename(absolute("replacement"), absolute(database));
  } else if (state === "hard-linked") await fs.link(absolute(database), absolute(linked));
  else if (state === "no longer excluded") hidden = false;
  else await fs.writeFile(absolute(database), "new");
  await deliver(batch(hint(database)));
  expect(fullPasses()).toBe(1);
  expect(changes().map(change => change.path)).toEqual(state === "hard-linked" ? [linked] : state === "no longer excluded" ? [database] : []);
});

it.each(["entry", "tree"] as const)("keeps a full pass while an %s scope names an excluded directory", async kind => {
  const excluded = path.join("notes", "b");
  const { fullPasses, deliver } = await start({ scopes: [{ path: path.join("notes", "a"), kind: "tree" }, { path: excluded, kind }],
    exclude: entry => entry.path === excluded });
  await fs.writeFile(absolute(note), "selected edit");
  await deliver(batch(hint(note)));
  expect(fullPasses()).toBe(1);
  expect(changes()).toEqual([{ path: note, type: "content" }]);
});

it("observes a selected file whose name an excluded entry scope spells differently", async context => {
  const actual = path.join("notes", "a", "State.sqlite");
  await fs.rename(absolute(database), absolute(database + ".moving"));
  await fs.rename(absolute(database + ".moving"), absolute(actual));
  if (!await fs.lstat(absolute(database)).catch(() => undefined)) { context.skip("case-sensitive fixture"); return; }
  const { fullPasses, deliver } = await start({ scopes: scoped });
  await fs.writeFile(absolute(database), "changed through the excluded spelling");
  await deliver(batch(hint(database)));
  expect(fullPasses()).toBeGreaterThan(0);
  expect(changes()).toEqual([{ path: actual, type: "content" }]);
});
