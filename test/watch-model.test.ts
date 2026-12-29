import fs from "node:fs/promises";
import { expect, it } from "vitest";
import * as fc from "fast-check";
import { root } from "../src/root.js";
import { watch } from "../src/watch.js";
import { watchBinding } from "../src/watch-native.js";
import { sequences } from "../scripts/watch-stress/model-operations.mjs";
import { runTransitions } from "../scripts/watch-stress/model-transitions.mjs";
import { runSequence } from "../scripts/watch-stress/model.mjs";

it.each([1, 42, 702])("keeps an invalidation-only cache coherent (poll seed %i)", async seed => {
  await expect(fc.assert(fc.property(sequences(0, 14), async operations => { await runSequence({ root, watch }, operations, { mode: "poll", settleMs: 0 }); }), { seed, numRuns: 1 })).resolves.toBeUndefined();
}, 30_000);

it("detects a consumer that misses content invalidations", async () => {
  const dropChanges: typeof watch = (capability, options) => watch(capability, {
    ...options,
    onInvalidate(event) { if (!event.changes) options.onInvalidate(event); },
  });
  await expect(runSequence({ root, watch: dropChanges }, [
    { kind: "put", slot: 0, target: 0, value: 1 },
  ], { mode: "poll", settleMs: 0 })).rejects.toThrow("stale or missing content");
}, 30_000);

it("preserves overlapping deep scopes after a coarse ancestor invalidation", async () => {
  const coarseChanges: typeof watch = (capability, options) => watch(capability, {
    ...options,
    onInvalidate(event) {
      options.onInvalidate(event.changes ? { ...event, changes: [{ path: "d0", type: "structural" }] } : event);
    },
  });
  await expect(runSequence({ root, watch: coarseChanges }, [
    { kind: "deep", slot: 0, target: 0, value: 0 },
    { kind: "scopes", slot: 0, target: 0, value: 4 },
    { kind: "put", slot: 0, target: 0, value: 1 },
  ], { mode: "poll", settleMs: 0 })).resolves.toMatchObject({ checkpoints: 1 });
}, 30_000);

it.skipIf(process.env.FS_SAFE_TEST_WATCH_EVENTS !== "1")("keeps an invalidation-only cache coherent with native events", async () => {
  expect(watchBinding("events")).toBeTruthy();
  await fc.assert(fc.property(sequences(0, 14), async operations => { await runSequence({ root, watch }, operations, { mode: "events", settleMs: 40 }); }), { seed: 702, numRuns: 2 });
}, 30_000);

it("checks missing trees, exclusions, directory lifecycle, and another subscription with a tiny budget", async () => {
  await expect(runTransitions({ root, watch }, 7, { mode: "poll" })).resolves.toMatchObject({ maxPendingPaths: 2, overflows: 0 });
}, 30_000);

it("joins both closes and removes the fixture without losing the transition failure", async () => {
  let directory = "", closes = 0;
  const closeFailure = new Error("injected close failure");
  const observedRoot: typeof root = async (name, defaults) => { directory = name; return root(name, defaults); };
  const faultyWatch: typeof watch = (capability, options) => {
    const owner = watch(capability, { ...options, onInvalidate(event) { if (!event.changes) options.onInvalidate(event); } });
    return { ...owner, async close() { await owner.close(); if (++closes === 1) throw closeFailure; } };
  };
  const error = await runTransitions({ root: observedRoot, watch: faultyWatch }, 7, { mode: "poll" })
    .then(() => undefined, error => error);
  expect(error).toBeInstanceOf(AggregateError);
  expect(error.errors[0].message).toContain("lost invalidation");
  expect(error.errors).toContain(closeFailure);
  expect(closes).toBe(2);
  await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
}, 30_000);

it.each([false, true])("rejects a lost polling invalidation within four passes (native-only=%s)", async nativeOnly => {
  let subscriptions = 0, passes = 0, selectedChange = false;
  const dropChanges: typeof watch = (capability, options) => {
    const selected = subscriptions++ === 0;
    const owner = watch(capability, {
      ...options,
      onInvalidate(event) {
        if (selected && event.changes?.length) selectedChange = true;
        if (!event.changes) options.onInvalidate(event);
      },
    });
    return { ...owner, async reconcile() {
      await owner.reconcile();
      if (selected && selectedChange) passes++;
    } };
  };
  await expect(runTransitions({ root, watch: dropChanges }, 7, { mode: "poll", nativeOnly }))
    .rejects.toThrow("lost invalidation: missing descendant plus sibling churn");
  expect(passes).toBe(4); // Count from creation, excluding filesystem-dependent setup.
}, 30_000);

it.each(["delay", "leak", "drop"])("isolates a second subscription through retirement (%s)", async scenario => {
  let retire: (() => void) | undefined, retired = false, delivered = 0;
  const observe: typeof watch = (capability, options) => {
    const scope = options.scopes[0];
    if (scope?.kind === "entry") {
      const notify = options.onInvalidate;
      if (scenario === "leak") {
        retire = () => notify({ reason: "event", changes: [{ path: scope.path, type: "content" }] });
      }
      return watch(capability, { ...options, onInvalidate(event) {
        if (!event.changes) return notify(event);
        if (scenario === "drop") return;
        if (!retired && scenario === "delay") {
          retire = () => notify(event);
          return;
        }
        delivered++;
        notify(event);
      } });
    }
    const owner = watch(capability, options);
    return { ...owner, async close() {
      await owner.close();
      if (!retired) {
        retired = true;
        retire?.();
      }
    } };
  };
  const result = runTransitions({ root, watch: observe }, 264, { mode: "poll" });
  if (scenario === "delay") {
    await expect(result).resolves.toMatchObject({ overflows: 0 });
    expect(delivered).toBeGreaterThan(0);
  } else {
    await expect(result).rejects.toThrow(scenario === "leak" ? "cross-subscription invalidation" : "second subscription lost its own write");
  }
}, 30_000);
