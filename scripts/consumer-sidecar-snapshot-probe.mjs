import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { configureFsSafeNative } from "@openclaw/fs-safe/config";
import { createFileLockManager } from "@openclaw/fs-safe/file-lock";
import { root } from "@openclaw/fs-safe/root";
import { nativeBinaryLoaded } from "./consumer-proof-metadata.mjs";

const mode = process.argv[2];
assert.ok(mode === "off" || mode === "require");
configureFsSafeNative({ mode });

const require = createRequire(import.meta.url);
const consumer = fsSync.realpathSync.native(process.cwd());
const expected = JSON.parse(await fs.readFile(path.join(consumer, "expected.json"), "utf8"));
const originalCwd = process.cwd();
const sandbox = await fs.realpath(await fs.mkdtemp(path.join(consumer, "sidecar-snapshot-proof-")));
const rows = [];
let receipt;
const moduleNames = [
  "config.js",
  "file-lock.js",
  "native-config.js",
  "root.js",
  "root-impl.js",
  "sidecar-lock.js",
  "sidecar-lock-acquire.js",
  "sidecar-lock-handle.js",
  "sidecar-lock-reclaim.js",
];

function hash(file) {
  return createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");
}

function throwCombined(primary, cleanup, message) {
  if (primary && cleanup.length) throw new AggregateError([primary, ...cleanup], message);
  if (primary) throw primary;
  if (cleanup.length === 1) throw cleanup[0];
  if (cleanup.length) throw new AggregateError(cleanup, message);
}

function assertInsideConsumer(file) {
  const relative = path.relative(consumer, fsSync.realpathSync.native(file));
  assert.ok(
    relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
    `package path escaped the consumer: ${file}`,
  );
}

async function createRow(label) {
  const directory = path.join(sandbox, label);
  const before = path.join(directory, "before");
  const after = path.join(directory, "after");
  await Promise.all([
    fs.mkdir(path.join(before, "locks"), { recursive: true }),
    fs.mkdir(path.join(after, "locks"), { recursive: true }),
  ]);
  await Promise.all([
    fs.writeFile(path.join(after, "sentinel"), "after-root-unchanged"),
    fs.writeFile(path.join(after, "locks", "sentinel"), "after-locks-unchanged"),
  ]);
  const canonicalBefore = fsSync.realpathSync.native(before);
  const targetPath = "state.json";
  return {
    label, targetPath,
    before: canonicalBefore,
    after: fsSync.realpathSync.native(after),
    expectedTargetPath: path.join(canonicalBefore, targetPath),
    options: {
      staleMs: 30_000,
      retry: { retries: 0 },
      payload: () => ({ owner: label }),
    },
  };
}

async function assertAfterTreeUnchanged(after) {
  assert.deepEqual((await fs.readdir(after)).sort(), ["locks", "sentinel"]);
  assert.deepEqual(await fs.readdir(path.join(after, "locks")), ["sentinel"]);
  assert.equal(await fs.readFile(path.join(after, "sentinel"), "utf8"), "after-root-unchanged");
  assert.equal(
    await fs.readFile(path.join(after, "locks", "sentinel"), "utf8"),
    "after-locks-unchanged",
  );
}

async function runRow(row) {
  const manager = createFileLockManager(`consumer-sidecar:${mode}:${row.label}:${sandbox}`);
  const cleanup = [];
  let handle;
  let pending;
  let primary;
  try {
    await assertAfterTreeUnchanged(row.after);
    const { options } = row;
    const { lockPath } = options;
    process.chdir(row.before);
    pending = manager.acquire(row.targetPath, options);
    process.chdir(row.after);
    row.afterStart?.();

    handle = await pending;
    assert.equal(handle.normalizedTargetPath, row.expectedTargetPath);
    assert.equal(handle.lockPath, row.expectedFilePath);
    assert.equal(await handle.verifyStillHeld(), true);
    assert.equal((await fs.stat(row.expectedFilePath)).isFile(), true);
    assert.equal(manager.heldEntries().length, 1);
    await assertAfterTreeUnchanged(row.after);
    await row.assertRoot?.();

    await handle.release();
    await assert.rejects(fs.stat(row.expectedFilePath), { code: "ENOENT" });
    assert.deepEqual(manager.heldEntries(), []);
    await assertAfterTreeUnchanged(row.after);
    await row.assertRoot?.();
    rows.push({
      label: row.label,
      targetPath: row.targetPath,
      lockPath,
      normalizedTargetPath: handle.normalizedTargetPath,
      returnedLockPath: handle.lockPath,
      expectedFilePath: row.expectedFilePath,
      verified: true,
      released: true,
    });
  } catch (error) {
    primary = error;
  }

  if (pending && !handle) {
    try { handle = await pending; }
    catch (error) {
      if (error !== primary) cleanup.push(error);
    }
  }
  if (handle) {
    try { await handle.release(); }
    catch (error) { cleanup.push(error); }
  }
  for (const entry of manager.heldEntries()) {
    try { await entry.forceRelease(); }
    catch (error) { cleanup.push(error); }
  }
  try { await manager.drain(); }
  catch (error) { cleanup.push(error); }
  try { assert.deepEqual(manager.heldEntries(), []); }
  catch (error) { cleanup.push(error); }
  try { process.chdir(originalCwd); }
  catch (error) { cleanup.push(error); }
  throwCombined(primary, cleanup, `sidecar consumer row ${row.label} and cleanup both failed`);
}

let failure;
try {
  const implicit = await createRow("relative-default");
  await runRow({ ...implicit, expectedFilePath: `${implicit.expectedTargetPath}.lock` });

  const relative = await createRow("relative-explicit");
  const relativeLock = path.join("locks", "state.lock");
  await runRow({
    ...relative,
    options: { ...relative.options, lockPath: relativeLock },
    expectedFilePath: path.join(relative.before, relativeLock),
  });

  const absolute = await createRow("absolute-spelling");
  const absoluteLock = `${path.join(absolute.before, "locks")}${path.sep}${path.sep}state.lock`;
  await runRow({
    ...absolute,
    options: { ...absolute.options, lockPath: absoluteLock },
    expectedFilePath: absoluteLock,
  });

  {
    const row = await createRow("root-capability");
    const firstDirectory = path.join(sandbox, row.label, "first-root");
    const secondDirectory = path.join(sandbox, row.label, "second-root");
    await Promise.all([
      fs.mkdir(firstDirectory, { recursive: true }),
      fs.mkdir(secondDirectory, { recursive: true }),
    ]);
    const firstRoot = await root(firstDirectory);
    const secondRoot = await root(secondDirectory);
    const lockPath = path.join(firstRoot.rootReal, "nested", "state.lock");
    let selectedRoot = firstRoot;
    let lockRootReads = 0;
    await runRow({
      ...row,
      expectedFilePath: lockPath,
      options: {
        ...row.options,
        lockPath,
        get lockRoot() {
          lockRootReads += 1;
          return selectedRoot;
        },
      },
      afterStart: () => {
        assert.equal(lockRootReads, 1);
        selectedRoot = secondRoot;
      },
      assertRoot: async () => {
        assert.equal(lockRootReads, 1);
        assert.deepEqual(await fs.readdir(secondRoot.rootReal), []);
      },
    });
  }

  if (process.platform === "win32") {
    for (const [label, file] of [["current-drive-rooted", "rooted.lock"], ["drive-relative", "drive-relative.lock"]]) {
      const row = await createRow(label);
      const absoluteLockPath = path.join(row.before, "locks", file);
      const driveRoot = path.parse(absoluteLockPath).root;
      assert.match(driveRoot, /^[A-Za-z]:[\\/]$/u);
      const lockPath = label === "current-drive-rooted"
        ? absoluteLockPath.slice(driveRoot.length - 1)
        : `${driveRoot.slice(0, 2)}locks${path.sep}${file}`;
      process.chdir(row.before);
      const expectedFilePath = path.resolve(lockPath);
      process.chdir(originalCwd);
      assert.equal(expectedFilePath, absoluteLockPath);
      await runRow({ ...row, options: { ...row.options, lockPath }, expectedFilePath });
    }
  }

  assert.equal(rows.length, process.platform === "win32" ? 6 : 4);

  const rootManifest = require.resolve("@openclaw/fs-safe/package.json");
  assertInsideConsumer(rootManifest);
  const packageDirectory = path.dirname(rootManifest);
  const rootRequire = createRequire(rootManifest);
  const expectedModuleNames = Object.keys(expected.sidecarModuleHashes).sort();
  assert.deepEqual(expectedModuleNames, [...moduleNames].sort());
  const compiledModules = {};
  for (const name of moduleNames) {
    const file = path.join(packageDirectory, "dist", name);
    assertInsideConsumer(file);
    const digest = hash(file);
    assert.equal(digest, expected.sidecarModuleHashes[name]);
    compiledModules[path.relative(consumer, file)] = digest;
  }
  for (const name of ["file-lock", "root", "config"]) {
    assert.equal(
      fsSync.realpathSync.native(require.resolve(`@openclaw/fs-safe/${name}`)),
      fsSync.realpathSync.native(path.join(packageDirectory, "dist", `${name}.js`)),
    );
  }

  const probeHash = hash(new URL(import.meta.url));
  const metadataHelperHash = hash(new URL("./consumer-proof-metadata.mjs", import.meta.url));
  assert.equal(probeHash, expected.sidecarProbeHash);
  assert.equal(metadataHelperHash, expected.metadataHelperHash);
  const binary = fsSync.realpathSync.native(rootRequire.resolve(expected.host.package));
  assertInsideConsumer(binary);
  const loaded = nativeBinaryLoaded(binary);
  assert.equal(loaded, mode === "require");

  receipt = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    mode,
    compiledModules,
    probeSha256: probeHash,
    metadataHelperSha256: metadataHelperHash,
    binary: path.relative(consumer, binary),
    binarySha256: hash(binary),
    nativeLoaded: loaded,
    rows,
  };
} catch (error) {
  failure = error;
}

const cleanup = [];
try { process.chdir(originalCwd); }
catch (error) { cleanup.push(error); }
try { await fs.rm(sandbox, { recursive: true }); }
catch (error) { cleanup.push(error); }
throwCombined(failure, cleanup, "sidecar consumer proof and cleanup both failed");
console.log(JSON.stringify(receipt));
