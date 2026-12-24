import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { isMainThread, Worker } from "node:worker_threads";

const require = createRequire(import.meta.url);
const pkg = require("@openclaw/fs-safe/package.json");
const exits = () => ["exit", "beforeExit"].map(event => process.listenerCount(event));
const before = exits();
const entries = Object.keys(pkg.exports).filter(name => name !== "./package.json");
const api = new Map();
await Promise.all((isMainThread ? entries : entries.reverse()).map(async name => {
  const surface = await import(pkg.name + name.slice(1));
  for (const [key, value] of Object.entries(surface)) {
    if (api.has(key)) assert.equal(value, api.get(key), `${name} has a separate ${key}`);
    api.set(key, value);
  }
}));
assert.deepEqual(exits(), before);
assert(!Object.keys(require.cache).some(file => file.endsWith(".node")));
for (const file of ["native", "internal", "watch-io", "native-config", "permission-exec", "windows-security-command"]) {
  assert.throws(() => require.resolve(`${pkg.name}/${file}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
}

const main = await import("@openclaw/fs-safe");
const config = await import("@openclaw/fs-safe/config");
const hooks = await import("@openclaw/fs-safe/test-hooks");
const locks = await import("@openclaw/fs-safe/file-lock");
assert.equal((await config.getFsSafeNativeStatus()).reason, "not-probed");
assert.equal(hooks.getFsSafeTestHooks(), undefined);
main.configureFsSafeNative({ mode: "off" });
assert.equal((await config.getFsSafeNativeStatus()).reason, "disabled");
main.configureFsSafeLocks({ staleMs: 120000 });
assert.equal((await import("@openclaw/fs-safe/advanced")).getFsSafeLockConfig().staleMs, 120000);

const dir = realpathSync(mkdtempSync("entry-state-"));
const target = join(dir, "fixture");
writeFileSync(target, "ok");
let reads = 0;
hooks.__setFsSafeTestHooksForTest({ afterRootReadPathResolution() { reads++; } });
const root = await main.root(dir);
assert.equal(await root.readText("fixture"), "ok");
assert.equal(reads, 1);
await assert.rejects(root.read("../outside"), main.FsSafeError);
const manager = locks.createFileLockManager("shared");
for (let i = 0; i < 2; i++) {
  const lock = await locks.acquireFileLock(target, { managerKey: "shared", lockRoot: root, payload: () => ({}) });
  try {
    assert.equal(manager.heldEntries().length, 1);
    assert.deepEqual(exits(), before.map(n => n + 1));
  } finally {
    await lock.release();
  }
  assert.equal(manager.heldEntries().length, 0);
}
if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url));
  assert.deepEqual(await once(worker, "exit"), [0]);
}
