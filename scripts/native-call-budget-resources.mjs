import assert from "node:assert/strict";
import { AsyncResource, createHook } from "node:async_hooks";
import { stat } from "node:fs/promises";

// Node patch releases can change the promises created by a bare metadata call.
// Count only descendants of this call, before instrumenting any fs-safe work.
async function measureMetadataOverhead() {
  const probe = new AsyncResource("fs-safe-metadata-calibration");
  const descendants = new Set([probe.asyncId()]);
  let promises = 0;
  const hook = createHook({ init(id, type, trigger) {
    if (!descendants.has(trigger)) return;
    descendants.add(id);
    if (type === "PROMISE") promises++;
  } });
  try {
    hook.enable();
    await probe.runInAsyncScope(() => stat(new URL(import.meta.url)));
  } finally {
    hook.disable();
    probe.emitDestroy();
  }
  assert.ok(promises === 5 || promises === 7, `unknown Node stat promise count: ${promises}`);
  return promises - 5;
}

// Bun's diagnostic suite uses its advertised Node compatibility version. Its
// async_hooks implementation does not expose the Node promise lineage above.
function bunMetadataOverhead() {
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  return major > 26 || (major === 26 && (minor < 15 || (minor === 15 && patch === 0))) ? 2 : 0;
}

const overhead = process.versions.bun ? bunMetadataOverhead() : await measureMetadataOverhead();

export function metadataPromiseOverhead(count) {
  return count * overhead;
}
