import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { root } from "../src/root.js";
import { watch, type WatchInvalidation, type WatchSubscription } from "../src/watch.js";
import { watchBinding } from "../src/watch-native.js";
import type { NativeWatchBatch } from "../src/watch-native.js";
import { getNativeBinding } from "../src/native.js";
import { __setFsSafeTestHooksForTest as hooks } from "../src/test-hooks.js";
import { watchDiagnostics } from "./helpers/watch-diagnostics.js";

const events = !!watchBinding("auto");
if (process.env.FS_SAFE_TEST_WATCH_EVENTS === "1" && !events) throw new Error("selection proof requires the source-built native binding");
let directory: string;
let owner: WatchSubscription | undefined;
beforeEach(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "watch-selection-")));
});
afterEach(async () => {
  hooks(); await owner?.close(); owner = undefined; vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

async function settle() {
  // Allow batching before a guarded checkpoint; reconciliation does not drain OS events.
  await delay(150); await owner!.reconcile();
}
function detailed(values: WatchInvalidation[], name: string) {
  expect(values.length).toBeGreaterThan(0);
  expect(values.every(value => value.reason !== "overflow" && value.changes?.every(change => change.path === name))).toBe(true);
}

describe.each(["events", "poll"] as const)("selected observation (%s)", mode => {
  const test = it.skipIf(mode === "events" && !events);
  test.each(["excluded transient", "atomic replacement"])("keeps detail without overflow for an %s file between passes", async operation => {
    const selected = path.join("src", "selected.ts");
    const temporary = path.join("src", "selected.ts.tmp");
    await fs.mkdir(path.join(directory, "src"));
    await fs.writeFile(path.join(directory, selected), "before");
    const diagnostics = watchDiagnostics(selected);
    onTestFailed(() => console.error(JSON.stringify(diagnostics.report())));
    const values: WatchInvalidation[] = [];
    owner = watch(await root(directory), {
      mode, scopes: [{ path: "src", kind: "tree" }], intervalMs: 60_000,
      exclude: entry => operation === "excluded transient" && entry.path.endsWith(".tmp"),
      onInvalidate: value => { diagnostics.invalidation(value); values.push(value); },
    });
    await owner.ready;
    diagnostics.phase("sentinel-write");
    await fs.writeFile(path.join(directory, selected), "fixture sentinel edit");
    diagnostics.phase("sentinel-written");
    if (mode === "events") await expect.poll(() => values.some(value => value.reason === "event" && value.changes?.some(change => change.path === selected)), { timeout: 5000 }).toBe(true);
    await diagnostics.quiet(owner); values.length = 0;
    expect(owner.health().mode).toBe(mode);
    for (let round = 0; round < 3; round++) {
      // Synchronous mutations leave no JS scan between creation and removal/rename.
      fsSync.writeFileSync(path.join(directory, temporary), `replacement ${round}`);
      if (operation === "excluded transient") fsSync.unlinkSync(path.join(directory, temporary));
      else fsSync.renameSync(path.join(directory, temporary), path.join(directory, selected));
      await owner.reconcile();
      if (operation === "atomic replacement" && mode === "events") await expect.poll(() => values.some(value => value.reason === "event" && value.changes?.some(change => change.path === selected)), { timeout: 5000 }).toBe(true);
      await diagnostics.quiet(owner);
      expect(values.every(value => value.reason !== "overflow")).toBe(true);
      expect(values.flatMap(value => value.changes ?? []).some(change => change.path === temporary)).toBe(false);
      if (operation === "atomic replacement") expect(values.some(value => value.changes?.some(change => change.path === selected))).toBe(true);
      else if (mode === "poll") expect(values).toEqual([]);
      if (mode === "poll") expect(values.every(value => value.reason === "reconcile")).toBe(true);
      values.length = 0;
    }
  }, 30_000);

  test("reconciles a watched subdirectory renamed away and recreated", async () => {
    const selected = path.join("src", "selected.ts");
    await fs.mkdir(path.join(directory, "src"));
    await fs.writeFile(path.join(directory, selected), "before");
    const diagnostics = watchDiagnostics(selected);
    onTestFailed(() => console.error(JSON.stringify(diagnostics.report())));
    const values: WatchInvalidation[] = [];
    const authority = await root(directory);
    owner = watch(authority, { mode, scopes: [{ path: "src", kind: "tree" }], intervalMs: 60_000,
      onInvalidate: value => { diagnostics.invalidation(value); values.push(value); },
    });
    await owner.ready; await diagnostics.quiet(owner); values.length = 0;
    fsSync.renameSync(path.join(directory, "src"), path.join(directory, "old"));
    fsSync.mkdirSync(path.join(directory, "src"));
    fsSync.writeFileSync(path.join(directory, selected), "replacement");
    fsSync.writeFileSync(path.join(directory, "old", "unobserved.tmp"), "stale watch");
    fsSync.unlinkSync(path.join(directory, "old", "unobserved.tmp"));
    await owner.reconcile();
    const deadline = performance.now() + 5000;
    if (mode === "events" && process.platform === "darwin") {
      // Reconciliation can observe the replacement before FSEvents delivers its batch.
      const marker = path.join("src", "replacement-ready");
      diagnostics.phase("marker-write");
      await fs.writeFile(path.join(directory, marker), "");
      diagnostics.phase("marker-written");
      await expect.poll(() => values.some(value => value.reason === "event" &&
        value.changes?.some(change => change.path === marker)), { timeout: Math.max(1, deadline - performance.now()) }).toBe(true);
    }
    await diagnostics.quiet(owner, 200, deadline);
    expect(values.some(value => value.reason === "overflow" || value.changes?.some(change => change.path === "src" && change.type === "structural"))).toBe(true);
    expect(values.flatMap(value => value.changes ?? []).some(change => change.path.endsWith("unobserved.tmp"))).toBe(false);
    expect(await authority.readText(selected)).toBe("replacement");
    values.length = 0;
    await fs.writeFile(path.join(directory, selected), "replacement edit");
    if (mode === "events") await expect.poll(() => values.some(value => value.reason === "event" && value.changes?.some(change => change.path === selected)), { timeout: 5000 }).toBe(true);
    await diagnostics.quiet(owner); detailed(values, selected);
    expect(owner.health().failure).toBeUndefined();
  }, 30_000);

  test("ignores creation, deletion and recreation of an excluded build tree with thousands of files", async () => {
    const diagnostics = watchDiagnostics("selected.ts");
    await fs.mkdir(path.join(directory, "dist"));
    await fs.writeFile(path.join(directory, "selected.ts"), "before");
    const values: WatchInvalidation[] = [];
    let backendOverflows = 0, reconciledOverflows = 0, consumedOverflows = 0, spuriousOverflows = 0;
    hooks({ afterWatchBackendOverflow: (_, phase) => {
      if (phase === "received") backendOverflows++; else reconciledOverflows++;
    } });
    const allowBackendOverflow = mode === "events" && process.platform !== "linux";
    const assertBurst = () => {
      expect(spuriousOverflows).toBe(0);
      if (allowBackendOverflow) {
        expect(values.every(value => value.reason === "overflow" && value.changes === undefined)).toBe(true);
        expect(values.length).toBeLessThanOrEqual(8);
      } else expect(values).toEqual([]);
    };
    const selectedDetail = (value: WatchInvalidation) => value.changes !== undefined &&
      value.changes.length > 0 && value.changes.every(change => change.path === "selected.ts");
    const assertRecovery = () => {
      expect(spuriousOverflows).toBe(0);
      expect(values.every(value => value.reason === "overflow"
        ? allowBackendOverflow && value.changes === undefined : selectedDetail(value))).toBe(true);
      expect(values.filter(value => value.reason === "overflow").length).toBeLessThanOrEqual(8);
    };
    const recoverSelected = async (phase: string) => {
      diagnostics.phase(phase);
      const deadline = performance.now() + 5000;
      let attempt = 0;
      do {
        const start = values.length, before = backendOverflows;
        await fs.writeFile(path.join(directory, "selected.ts"), `${phase}-${++attempt}`);
        if (mode === "poll") await owner!.reconcile();
        await delay(200);
        assertRecovery();
        const witnessed = values.slice(start).some(value =>
          (mode === "poll" || value.reason === "event") && selectedDetail(value));
        if (witnessed) {
          await diagnostics.quiet(owner!, 1000);
          assertRecovery();
          if (backendOverflows === before) return;
        }
      } while (performance.now() < deadline);
      throw new Error("selected watch detail did not recover after fixture activity");
    };
    owner = watch(await root(directory), {
      mode, scopes: [{ path: "", kind: "tree" }], intervalMs: 60_000,
      // The workload tests selection; genuine native detail exhaustion is a separate contract.
      maxPendingPaths: 4096, exclude: entry => entry.kind === "directory" && entry.path === "dist",
      onInvalidate: value => {
        diagnostics.invalidation(value);
        if (value.reason === "overflow") {
          if (reconciledOverflows <= consumedOverflows) spuriousOverflows++;
          consumedOverflows = reconciledOverflows;
        }
        values.push(value);
      },
    });
    try {
      await owner.ready; await settle(); values.length = 0;
      // A selected witness separates delayed setup activity from excluded-only churn.
      await recoverSelected("fixture-drain"); values.length = 0;
      diagnostics.phase("excluded-churn");
      for (let cycle = 0; cycle < 2; cycle++) {
        await fs.rm(path.join(directory, "dist"), { recursive: true }); await settle();
        assertBurst();
        await fs.mkdir(path.join(directory, "dist"));
        for (let start = 0; start < 2048; start += 32) {
          await Promise.all(Array.from({ length: 32 }, (_, index) => fs.writeFile(path.join(directory, "dist", `file-${start + index}`), "build output")));
        }
        await settle(); assertBurst();
      }
      // Real drops can outlive the churn. Retain and validate them until selected
      // event detail resumes and stays quiet, before measuring one isolated edit.
      await recoverSelected("churn-recovery");
      const overflows = values.filter(value => value.reason === "overflow").length;
      values.length = 0;
      diagnostics.phase("selected-edit");
      await fs.writeFile(path.join(directory, "selected.ts"), "selected edit");
      if (mode === "events") await expect.poll(() => values.some(value => value.reason === "event" && selectedDetail(value)), { timeout: 5000 }).toBe(true);
      await settle(); detailed(values, "selected.ts");
      expect(spuriousOverflows).toBe(0);
      expect(owner.health().failure).toBeUndefined();
      console.log(JSON.stringify({ proof: "watch-excluded-build", platform: process.platform, mode, files: 4096, overflows, backendOverflows, spuriousOverflows, detailedDeliveryResumed: true }));
    } catch (error) {
      console.error(JSON.stringify({ proof: "watch-excluded-build-failure", mode, platform: process.platform, values,
        backendOverflows, reconciledOverflows, consumedOverflows, spuriousOverflows, ...diagnostics.report() }));
      throw error;
    }
  }, 60_000);

  test("keeps Config entry scopes quiet during heavy sibling churn and details selected edits", async () => {
    const diagnostics = watchDiagnostics("config.json");
    try {
      await fs.writeFile(path.join(directory, "config.json"), "before");
      const values: WatchInvalidation[] = [];
      owner = watch(await root(directory), { mode, scopes: [{ path: "config.json", kind: "entry" }], intervalMs: 60_000,
        onInvalidate: value => { diagnostics.invalidation(value); values.push(value); },
      });
      await owner.ready;
      diagnostics.phase("fixture-drain");
      // FSEvents may deliver setup creation after ready. Establish real delivery
      // and drain trailing events before the strict sibling-only measurement.
      await fs.writeFile(path.join(directory, "config.json"), "fixture sentinel edit");
      if (mode === "events") await expect.poll(() => values.some(value => value.reason === "event" && value.changes?.some(change => change.path === "config.json")), { timeout: 5000 }).toBe(true);
      await diagnostics.quiet(owner);
      values.length = 0;
      diagnostics.phase("sibling-churn");
      for (let cycle = 0; cycle < 32; cycle++) {
        const names = Array.from({ length: 32 }, (_, n) => path.join(directory, `sibling-${n}`));
        await Promise.all(names.map(name => fs.mkdir(name)));
        await Promise.all(names.map(name => fs.writeFile(path.join(name, "unselected"), "noise")));
        await Promise.all(names.map(name => fs.rm(name, { recursive: true })));
      }
      await settle(); expect(values).toEqual([]);
      diagnostics.phase("selected-edit");
      await fs.writeFile(path.join(directory, "config.json"), "selected config edit");
      if (mode === "events") await expect.poll(() => values.length, { timeout: 5000 }).toBeGreaterThan(0);
      await settle(); detailed(values, "config.json");
      console.log(JSON.stringify({ proof: "watch-config-siblings", platform: process.platform, mode, siblingOperations: 3072, overflows: 0, diagnostic: diagnostics.report().selectedHints }));
    } catch (error) {
      console.error(JSON.stringify({ proof: "watch-config-failure", mode, platform: process.platform, ...diagnostics.report() }));
      throw error;
    }
  }, 60_000);
});

it.skipIf(!events)("preserves detail through slow selected-path passes and coalesces pending hints", async () => {
  const native = getNativeBinding()!;
  const register = native.watchRegister!;
  vi.spyOn(native, "watchRegister").mockImplementation((root, limit, _callback, persistent) => register(root, limit, () => {}, persistent));
  let emit!: (batch: NativeWatchBatch) => void;
  hooks({ afterWatchBackendCreated: (_, callback) => { emit = callback; } });
  await fs.writeFile(path.join(directory, "selected"), "before");
  const values: WatchInvalidation[] = [];
  owner = watch(await root(directory), { mode: "events", scopes: [{ path: "selected", kind: "entry" }], intervalMs: 60_000,
    onInvalidate: value => { values.push(value); },
  });
  await owner.ready; await owner.reconcile(); values.length = 0;
  let passes = 0;
  const hint = () => emit({ overflow: false, hints: [{ directory: "", name: "selected", event: "change" }] });
  let done!: () => void;
  const completed = new Promise<void>(resolve => { done = resolve; });
  hooks({ beforeWatchRegistration: async () => {
    const pass = ++passes;
    await delay(40); // Deterministically exceed the old 25 ms scan-duration rule.
    if (pass < 4) {
      await fs.writeFile(path.join(directory, "selected"), `edit-${pass}`);
      for (let n = 0; n < 100; n++) hint();
    } else done();
  } });
  hint(); await owner.reconcile(); await completed; await owner.reconcile();
  detailed(values, "selected");
  expect(values.every(value => value.reason === "event")).toBe(true);
  expect(passes).toBeGreaterThanOrEqual(4);
  expect(passes).toBeLessThanOrEqual(5);
});
