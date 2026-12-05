import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { root } from "../../dist/root.js";
import { stageFileInDirectory } from "../../dist/advanced.js";
import { acquireFileLock } from "../../dist/file-lock.js";
import { configureFsSafeNative } from "../../dist/config.js";
import { requireNativeBinding, getNativeFallbackDiagnostic } from "../../dist/native.js";

assert.equal(process.platform, "android");
assert.equal(process.arch, "arm64");
assert.equal(process.env.FS_SAFE_TEST_NO_OPENAT2, undefined);
configureFsSafeNative({ mode: "require" });
const native = requireNativeBinding();
const base = fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-android-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
function fixture(name) { const dir = path.join(base, name); fs.mkdirSync(dir); return dir; }

test("loads the real Android package and reports best-effort nested containment", () => {
  assert.equal(getNativeFallbackDiagnostic().reason, "loaded");
  const dir = fixture("walk");
  fs.mkdirSync(path.join(dir, "nested"));
  fs.writeFileSync(path.join(dir, "nested/file"), "payload");
  const parent = fs.openSync(dir, "r");
  try {
    const opened = native.openBeneath(parent, "nested/file", fs.constants.O_RDONLY);
    try {
      assert.equal(opened.containment, "best-effort");
      assert.equal(fs.readFileSync(opened.fd, "utf8"), "payload");
    } finally { native.closeOwnedFd(opened.fd); }
    assert.equal(native.ownedTreeRemovalAvailable(parent), false);
  } finally { fs.closeSync(parent); }
});

test("rejects traversal and escaping symlinks; permits an in-root relative link", async () => {
  const dir = fixture("confinement");
  fs.mkdirSync(path.join(dir, "nested"));
  fs.writeFileSync(path.join(dir, "nested/file"), "inside");
  fs.symlinkSync("nested", path.join(dir, "alias"));
  fs.symlinkSync("..", path.join(dir, "escape"));
  const parent = fs.openSync(dir, "r");
  try {
    for (const name of ["../walk/nested/file", "escape/walk/nested/file"]) {
      assert.throws(() => native.openBeneath(parent, name, fs.constants.O_RDONLY));
    }
    const opened = native.openBeneath(parent, "alias/file", fs.constants.O_RDONLY);
    try { assert.equal(fs.readFileSync(opened.fd, "utf8"), "inside"); }
    finally { native.closeOwnedFd(opened.fd); }
    const scoped = await root(dir);
    await assert.rejects(scoped.readText("escape/walk/nested/file"));
  } finally { fs.closeSync(parent); }
});

test("creates, replaces, copies and moves nested files with native mode required", async () => {
  const dir = fixture("mutations");
  const scoped = await root(dir);
  await scoped.mkdir("nested");
  await scoped.create("nested/file", "first");
  await assert.rejects(scoped.create("nested/file", "clobber"), { code: "already-exists" });
  await scoped.write("nested/file", "replacement");
  await scoped.copyIn("nested/copy", path.join(dir, "nested/file"), { clone: "never", overwrite: false });
  await scoped.move("nested/copy", "nested/moved");
  assert.equal(await scoped.readText("nested/moved"), "replacement");
});

test("publishes native staged files without hard links and preserves collision contents", async () => {
  const dir = fixture("stages");
  for (const content of ["first", "replacement"]) {
    const staged = await stageFileInDirectory({ directory: dir, content });
    try { await staged.publish("file", { overwrite: content !== "first" }); }
    finally { await staged.cleanup(); }
    assert.equal(fs.readFileSync(path.join(dir, "file"), "utf8"), content);
  }
  const staged = await stageFileInDirectory({ directory: dir, content: "clobber" });
  try { await assert.rejects(staged.publish("file", { overwrite: false }), { code: "already-exists" }); }
  finally { assert.equal((await staged.cleanup()).status, "preserved"); }
  assert.equal(fs.readFileSync(path.join(dir, "file"), "utf8"), "replacement");
  assert.equal(fs.readFileSync(path.join(dir, staged.receipt.temporaryBasename), "utf8"), "clobber");
});

for (const mode of ["require", "off"]) {
  test(`sidecar locks admit one owner and preserve unknown owners (${mode}, linkat denied)`, async () => {
    configureFsSafeNative({ mode });
    const dir = fixture(`locks-${mode}`);
    const target = path.join(dir, "state");
    const options = { payload: () => ({ owner: "proof" }), retry: { retries: 0 }, timeoutMs: 0, staleMs: Infinity };
    const lock = await acquireFileLock(target, { ...options, managerKey: `${mode}-first` });
    try {
      await assert.rejects(acquireFileLock(target, { ...options, managerKey: `${mode}-second` }), { code: "file_lock_timeout" });
    } finally { await lock.release(); }
    fs.writeFileSync(`${target}.lock`, '{"owner":', { flag: "wx", mode: 0o600 });
    await assert.rejects(acquireFileLock(target, {
      ...options, staleMs: 0, managerKey: `${mode}-unknown`, staleRecovery: "remove-if-unchanged", shouldRemoveStaleLock: () => true,
    }), { code: "file_lock_timeout" });
    assert.equal(fs.readFileSync(`${target}.lock`, "utf8"), '{"owner":');
    configureFsSafeNative({ mode: "require" });
  });
}
