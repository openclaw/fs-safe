import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRenameWriter } from "./rename-writer.mjs";

const lossObservers = new Map();
export function recordNativeLoss(root, phase) {
  const observer = lossObservers.get(root);
  if (!observer) return;
  if (phase === "received") observer.losses++;
  if (phase === "reconciled") observer.reconciled = true;
}

// Native-only diagnosis separates transport latency from the bounded guarded
// passes that every mode promises. The cache is refreshed only by invalidations.
export async function runTransitions({ root, watch }, seed, { mode, maxPendingPaths = 2 + seed % 7, nativeOnly = false, passes = nativeOnly && mode === "events" ? 400 : 4 } = {}) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "watch-transitions-"));
  const full = name => path.join(temporary, name);
  const steady = path.join("other", "steady");
  const recovery = path.join("recovery", "probe");
  const writer = createRenameWriter();
  let canonical, failure;
  const native = { losses: 0, reconciled: false }, opaqueNames = [];
  const owners = new Set(), events = [], health = [];
  const observed = new Set(), expected = new Map(), cache = new Map();
  let stage = "setup", pending = false, callbackError, owner, checks = 0;
  const features = { caseAlias: false, normalizationAlias: false, undecodable: process.platform === "linux" };
  try {
    canonical = await fs.realpath(temporary);
    lossObservers.set(canonical, native);
    await fs.mkdir(full("anchor"));
    await fs.mkdir(full("other"));
    await fs.mkdir(full("recovery"));
    await fs.writeFile(full(steady), "unchanged");
    await fs.writeFile(full("anchor/Caf\u00e9"), "probe");
    const probe = await fs.stat(full("anchor/Caf\u00e9"), { bigint: true });
    for (const [feature, name] of [["caseAlias", "anchor/CAF\u00c9"], ["normalizationAlias", "anchor/Cafe\u0301"]]) {
      const alias = await fs.stat(full(name), { bigint: true }).catch(() => undefined);
      features[feature] = alias?.dev === probe.dev && alias?.ino === probe.ino;
    }
    await fs.unlink(full("anchor/Caf\u00e9"));
    const selected = path.join("anchor", "caf\u00e9", "missing");
    const actualComponent = seed % 2 && features.caseAlias ? "CAF\u00c9" : features.normalizationAlias ? "cafe\u0301" : "caf\u00e9";
    const actual = path.join("anchor", actualComponent, "missing");
    let scopes = [{ path: selected, kind: "tree", depth: 3 }];
    const capability = await root(temporary);
    const excluded = name => path.basename(name).startsWith(".save-") || name.split(path.sep).includes("excluded");
    const inScope = name => scopes.some(scope => name === scope.path || (scope.kind === "tree" && name.startsWith(scope.path + path.sep) && name.slice(scope.path.length + 1).split(path.sep).length <= scope.depth));
    async function snapshot() {
      const result = new Map();
      for (const scope of scopes) {
        let stat;
        try { stat = await capability.stat("./" + scope.path); }
        catch (error) { if (["not-found", "ENOENT"].includes(error.code)) continue; throw error; }
        if (!stat.isDirectory) { result.set(scope.path, "file:" + await capability.readText("./" + scope.path)); continue; }
        result.set(scope.path, "directory");
        async function visit(directory, depth) {
          if (!depth) return;
          for (const entry of await capability.list("./" + directory, { withFileTypes: true })) {
            const name = path.join(directory, entry.name);
            if (excluded(name)) continue;
            assert.equal(entry.isSymbolicLink, false);
            result.set(name, entry.isDirectory ? "directory" : "file:" + await capability.readText("./" + name));
            if (entry.isDirectory) await visit(name, depth - 1);
          }
        }
        if (scope.kind === "tree") await visit(scope.path, scope.depth);
      }
      return result;
    }
    const sorted = map => [...map].sort(([a], [b]) => a.localeCompare(b));
    function advance(subscription) {
      return mode === "poll" || !nativeOnly ? subscription.reconcile() : delay(25);
    }
    async function checkpoint(label, requiredEvent) {
      stage = label;
      for (let pass = 0; pass < passes; pass++) {
        await advance(owner);
        if (callbackError) throw callbackError;
        assert.equal(owner.health().failure, undefined, label);
        if (pending) {
          pending = false;
          const next = await snapshot();
          cache.clear();
          for (const [name, value] of next) { cache.set(name, value); observed.add(name); }
        }
        const notified = !requiredEvent || events.slice(requiredEvent.since).some(event =>
          !event.changes || event.changes.some(change => change.path === requiredEvent.path));
        if (JSON.stringify(sorted(cache)) === JSON.stringify(sorted(expected)) && notified) {
          assert.deepEqual(sorted(await snapshot()), sorted(expected), `reference model: ${label}`);
          checks++; return;
        }
      }
      assert.deepEqual(sorted(cache), sorted(expected), `lost invalidation: ${label}`);
      assert.fail(`missing metadata invalidation: ${label}`);
    }
    function subscribe() {
      owner = watch(capability, { mode, scopes, intervalMs: 60_000, maxPendingPaths,
        exclude: entry => excluded(entry.path),
        onHealth: value => { health.push(value); },
        onInvalidate: event => {
          // The reconciled loss hook runs immediately before the affected callback.
          native.reconciled = false;
          try {
            if (event.reason === "overflow") {
              const differences = new Set([...cache.keys(), ...expected.keys()].filter(name => cache.get(name) !== expected.get(name))).size;
              assert.ok(native.losses > 0 || differences > maxPendingPaths, `overflow without backend loss or diff exhaustion at ${stage}`);
              native.losses = 0;
            }
            for (const change of event.changes ?? []) {
              assert.ok(inScope(change.path), `outside selection: ${change.path}`);
              assert.equal(excluded(change.path), false, `excluded name: ${change.path}`);
              assert.ok(observed.has(change.path) || expected.has(change.path) || scopes.some(scope => scope.path === change.path), `unobserved name: ${change.path}`);
            }
            events.push({ stage, ...event }); pending = true;
          } catch (error) { callbackError ??= error; throw error; }
        },
      });
      owners.add(owner);
      return owner;
    }
    await subscribe().ready;
    await checkpoint("missing baseline");
    const unrelated = [];
    let confirmedLosses = 0;
    const other = watch(capability, { mode, intervalMs: 60_000,
      scopes: [{ path: steady, kind: "entry" }, { path: recovery, kind: "entry" }],
      onInvalidate: event => {
        if (native.reconciled && event.reason === "overflow" && event.changes === undefined) confirmedLosses++;
        else unrelated.push(event);
        native.reconciled = false;
      } });
    owners.add(other); await other.ready;
    const baseline = unrelated.shift();
    assert.equal(baseline?.reason, "reconcile", "missing second subscription baseline");
    assert.equal(baseline.changes, undefined);
    const churn = async () => {
      for (let i = 0; i < 12 + seed % 13; i++) {
        const sibling = full(`anchor/sibling-${i}`);
        await fs.writeFile(sibling, String(seed)); await fs.unlink(sibling);
      }
    };
    if (!features.normalizationAlias) {
      const distinct = path.join("anchor", "cafe\u0301", "missing");
      await fs.mkdir(full(distinct), { recursive: true });
      await fs.writeFile(full(path.join(distinct, "file")), "unselected normalization variant");
      await checkpoint("distinct Unicode missing-descendant variant");
    }
    expected.set(selected, "directory");
    expected.set(path.join(selected, "file"), "file:created");
    await Promise.all([churn(), (async () => {
      await fs.mkdir(full(actual), { recursive: true });
      await fs.writeFile(full(path.join(actual, "file")), "created");
    })()]);
    await checkpoint("missing descendant plus sibling churn");
    // Temp noise exceeds the queue budget, but the selected diff has one entry.
    expected.set(path.join(selected, "file"), "file:atomic replacement");
    await Promise.all([churn(), (async () => {
      const temp = path.join(actual, `.save-${seed}`);
      await fs.writeFile(full(temp), "atomic replacement");
      await writer.rename(full(temp), full(path.join(actual, "file")));
    })()]);
    await checkpoint("atomic save");
    await fs.mkdir(full(path.join(actual, "excluded")));
    await fs.writeFile(full(path.join(actual, "excluded", "private")), "excluded");
    await checkpoint("excluded subtree");
    if (features.undecodable) {
      const bad = Buffer.concat([Buffer.from(full("anchor") + path.sep), Buffer.from([0xff])]);
      opaqueNames.push(bad);
      await fs.writeFile(bad, "undecodable unselected sibling");
      expected.set(path.join(selected, "file"), "file:after undecodable");
      await fs.writeFile(full(path.join(actual, "file")), "after undecodable");
      await checkpoint("undecodable sibling");
      await fs.unlink(bad);
    }
    if (process.platform !== "win32") {
      const since = events.length;
      await fs.chmod(full(actual), 0o750);
      await checkpoint("directory chmod", { since, path: selected });
    }
    // Retire and replace scopes while a separate owner remains live and quiet.
    const retiring = owner;
    await retiring.close(); owners.delete(retiring);
    await subscribe().ready;
    const superseded = owner.setScopes([{ path: "absent", kind: "tree", depth: 1 }]);
    const replacement = owner.setScopes(scopes);
    await assert.rejects(superseded, { name: "AbortError" }); await replacement;
    await checkpoint("retirement and scope replacement");
    await writer.rename(full(actual), full(path.join("anchor", "retired")));
    expected.clear();
    await checkpoint("watched directory rename");
    await fs.mkdir(full(actual), { recursive: true }); expected.set(selected, "directory");
    await checkpoint("watched directory recreation");
    await fs.rm(full(actual), { recursive: true }); expected.clear();
    await checkpoint("watched directory delete");
    if (features.undecodable) {
      await fs.mkdir(full(actual), { recursive: true }); expected.set(selected, "directory");
      await checkpoint("selected undecodable preparation");
      const bad = Buffer.concat([Buffer.from(full(actual) + path.sep), Buffer.from([0xff])]);
      opaqueNames.push(bad);
      await fs.writeFile(bad, "selected undecodable child");
      await assert.rejects(owner.reconcile(), { code: "invalid-path" });
      assert.equal(owner.health().state, "unavailable");
      assert.equal(owner.health().failure?.code, "invalid-path");
      await fs.unlink(bad);
      checks++;
    }
    // Join the last primary owner before attributing Root-wide loss to the survivor.
    await owner.close(); owners.delete(owner);
    if (mode === "poll") await other.reconcile();
    await delay(100);
    assert.equal(other.health().failure, undefined, "other subscription failed closed");
    assert.ok(["ready", "reconciling"].includes(other.health().state), "other subscription stopped");
    assert.deepEqual(unrelated, [], "cross-subscription invalidation");
    stage = "second subscription deletion";
    const lossesBefore = confirmedLosses;
    await fs.unlink(full(steady));
    async function structuralChange(target, since) {
      for (let pass = 0; pass < passes; pass++) {
        await advance(other);
        assert.equal(other.health().failure, undefined, stage);
        if (unrelated.slice(since).some(event => event.changes?.some(change =>
          change.path === target && change.type === "structural"))) return true;
      }
      return false;
    }
    const deleted = await structuralChange(steady, 0);
    let recoveryStart = Infinity;
    if (confirmedLosses > lossesBefore) {
      // A late deletion hint can still describe steady. Only a fresh change
      // under a previously untouched parent proves delivery after that loss.
      stage = "second subscription recovery";
      recoveryStart = unrelated.length;
      await fs.writeFile(full(recovery), "probe", { flag: "wx" });
      assert.ok(await structuralChange(recovery, recoveryStart), "second subscription missed recovery");
    } else {
      assert.ok(deleted, "second subscription missed deletion");
    }
    await other.close(); owners.delete(other);
    assert.equal(other.health().failure, undefined, stage);
    assert.ok(unrelated.every((event, index) => event.reason !== "overflow" && event.changes?.length &&
      event.changes.every(change => change.path === steady || (index >= recoveryStart && change.path === recovery))),
      "second subscription received unrelated change");
    checks++;
    assert.equal(health.some(value => value.state === "unavailable"), features.undecodable);
    return { checks, features, maxPendingPaths, invalidations: events.length, overflows: events.filter(event => event.reason === "overflow").length, ...writer.metrics };
  } catch (cause) {
    failure = new Error(`watch transitions seed ${seed}, ${mode}, ${stage}: ${cause?.message ?? String(cause)}`, { cause });
    throw failure;
  } finally {
    lossObservers.delete(canonical);
    const closed = await Promise.allSettled([...owners].map(owner => Promise.resolve().then(() => owner.close())));
    const errors = closed.filter(result => result.status === "rejected").map(result => result.reason);
    for (const name of opaqueNames) {
      try { await fs.unlink(name); }
      catch (error) { if (error.code !== "ENOENT") errors.push(error); }
    }
    try { await fs.rm(temporary, { force: true, recursive: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(failure ? [failure, ...errors] : errors, "watch transition cleanup failed");
  }
}
