// Minimal ordinary-Node comparisons; these are not equivalent security implementations.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import JSZip from "jszip";
import { create as createTar, extract as extractTar } from "tar";
import { applyBenchmarkPrivateWindowsAcl } from "./windows-private-directory.mjs";

export async function nodeBaselineCases(api, workspace, filter = "") {
  applyBenchmarkPrivateWindowsAcl(api, workspace);
  const p = (name) => path.join(workspace, name);
  const data = Buffer.from('{"ok":true,"count":42}\n');
  const json = JSON.parse(data);
  const previous = Buffer.alloc(data.length);
  fs.writeFileSync(p("input"), data);
  fs.mkdirSync(p("private"), { mode: 0o700 });
  fs.writeFileSync(p("private/state"), data, { mode: 0o600 });
  const root = await api.root(workspace);
  const store = api.jsonStore({ filePath: p("private/state"), durable: false });
  const cases = [];
  const add = (operation, safe, raw, caveat, options = {}) => {
    if (!operation.includes(filter)) return;
    cases.push({ operation, safe, raw, caveat, ...options });
  };
  const bytes = (result) => assert.deepEqual(result, data);
  const content = (name, expected = data) => () => assert.deepEqual(fs.readFileSync(p(name)), expected);
  const absent = (name) => () => assert.equal(fs.existsSync(p(name)), false);
  const selectMove = ["move", "move-separate-parents", "move-no-clobber"].some(name => name.includes(filter));
  const retainMoveTargets = process.platform === "win32" && selectMove;
  if (retainMoveTargets) fs.mkdirSync(p("move-retired"));
  let moveSequence = 0;
  const prepareMove = (from, to, overwrite) => {
    // Repeated NTFS record reuse can flip Node's signed bigint inode projection.
    // Keep retired targets during setup; timed paths still have one link each.
    if (retainMoveTargets && fs.existsSync(p(to))) {
      fs.renameSync(p(to), p(`move-retired/${moveSequence++}`));
    }
    fs.writeFileSync(p(from), data);
    if (overwrite) fs.writeFileSync(p(to), previous);
    else fs.rmSync(p(to), { force: true });
  };
  const readCaveat = "Node reads a trusted path; fs-safe additionally validates confinement and file identity.";
  add("read", () => root.readBytes("input"), () => fsp.readFile(p("input")), readCaveat, { verify: bytes });
  add("read-sync", () => api.readRegularFileSync({ filePath: p("input") }).buffer,
    () => fs.readFileSync(p("input")), "Standalone readRegularFileSync versus readFileSync; regular-file and identity checks are extra.", { sync: true, verify: bytes });
  add("read-open", () => root.open("input"), () => fsp.open(p("input"), "r"), readCaveat, {
    verify: (opened) => assert((opened.handle ?? opened).fd >= 0),
    after: async (opened) => { await (opened.handle ?? opened).close(); },
  });
  add("read-local", async () => (await api.readLocalFileSafely({ filePath: p("input") })).buffer,
    () => fsp.readFile(p("input")), "Unrooted regular-file and identity admission, without Root confinement.", { verify: bytes });
  add("read-local-bounded", async () => (await api.readLocalFileSafely({ filePath: p("input"), maxBytes: data.length })).buffer,
    () => fsp.readFile(p("input")), "Unrooted identity admission and bounded reading; Node has no byte cap.", { verify: bytes });
  const verifyJson = (result) => assert.deepEqual(result, json);
  add("readJson", () => root.readJson("input"), async () => JSON.parse(await fsp.readFile(p("input"), "utf8")), readCaveat, { verify: verifyJson });
  add("readJson-sync", () => api.readJsonSync(p("input")), () => JSON.parse(fs.readFileSync(p("input"), "utf8")), readCaveat, { sync: true, verify: verifyJson });
  add("A/A-read", () => fsp.readFile(p("input")), () => fsp.readFile(p("input")),
    "Noise control: both arms are the same ordinary Node readFile, not fs-safe.", { verify: bytes, control: true });
  for (const durable of [true, false]) {
    const caveat = `Node truncates in place${durable ? " and fsyncs the file once" : " without fsync"}; fs-safe stages and atomically renames${durable ? ", also synchronizing publication where supported" : " without durability sync"}.`;
    const write = async () => {
      const handle = await fsp.open(p("output"), "w", 0o600);
      try { await handle.writeFile(data); if (durable) await handle.sync(); }
      finally { await handle.close(); }
    };
    const writeSync = () => {
      const fd = fs.openSync(p("output"), "w", 0o600);
      try { fs.writeFileSync(fd, data); if (durable) fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
    };
    const before = () => fs.writeFileSync(p("output"), previous);
    add(`write-${durable}`, () => root.write("output", data, { durable }), write, caveat,
      { before, verify: content("output") });
    add(`write-sync-${durable}`, () => api.replaceFileAtomicSync({ filePath: p("output"), content: data, syncTempFile: durable, syncParentDir: durable }),
      writeSync, "Standalone replaceFileAtomicSync. " + caveat, { sync: true, before, verify: content("output") });
  }
  add("create", () => root.create("new", data, { durable: false }), () => fsp.writeFile(p("new"), data, { flag: "wx" }),
    "Exclusive creation; fs-safe adds guarded atomic publication. Durability disabled.",
    { before: () => fs.rmSync(p("new"), { force: true }), verify: content("new") });
  add("create-sync", () => {
    const handle = api.createFileSync(p("new-sync"));
    try { fs.writeFileSync(handle.fd, data); } finally { handle.close(); }
  }, () => fs.writeFileSync(p("new-sync"), data, { flag: "wx" }),
  "Standalone createFileSync plus writing and closing the owned descriptor versus exclusive writeFileSync.",
  { sync: true, before: () => fs.rmSync(p("new-sync"), { force: true }), verify: content("new-sync") });
  add("append", () => root.append("append", data, { durable: false }), () => fsp.appendFile(p("append"), data),
    "Node appendFile versus guarded append; durability disabled.",
    { before: () => fs.writeFileSync(p("append"), data), verify: content("append", Buffer.concat([data, data])) });
  add("copyIn", () => root.copyIn("copy", p("input"), { durable: false }), () => fsp.copyFile(p("input"), p("copy")),
    "Existing destination; Node copyFile versus guarded staged copy with identity checks. Durability disabled.",
    { before: () => fs.writeFileSync(p("copy"), previous), verify: content("copy") });
  for (const [name, source, options] of [
    ["root-source", { root, relativePath: "input" }, { durable: false }],
    ["preserve-metadata", p("input"), { durable: false, preserveMetadata: true, preserveSourceMode: true }],
    ["clone-auto", p("input"), { durable: false, clone: "auto" }],
    ["default", p("input"), {}],
    ["no-overwrite", p("input"), { durable: false, overwrite: false }],
  ]) {
    add(`copyIn-${name}`, () => root.copyIn("copy", source, options), () => fsp.copyFile(p("input"), p("copy")),
      `Root.copyIn ${name}; Node copies a trusted path without source admission, publication or metadata/durability guarantees.`,
      { before: () => options.overwrite === false ? fs.rmSync(p("copy"), { force: true }) : fs.writeFileSync(p("copy"), previous),
        verify: content("copy") });
  }
  add("copyRootFileSync", () => api.copyRootFileSync({ source: { rootPath: workspace, absolutePath: p("input") },
    destination: { rootPath: workspace, absolutePath: p("copy") } }),
  () => fs.copyFileSync(p("input"), p("copy"), fs.constants.COPYFILE_EXCL),
  "Absent destination; exclusive Node copy versus guarded copy retaining an owned descriptor. Descriptor close is outside timing.",
  { sync: true, before: () => fs.rmSync(p("copy"), { force: true }), verify: content("copy"), after: (result) => result?.close() });
  add("remove", () => root.remove("remove"), () => fsp.unlink(p("remove")),
    "Single regular file; unlink versus guarded removal.", { before: () => fs.writeFileSync(p("remove"), data), verify: absent("remove") });
  add("move", () => root.move("from", "to", { overwrite: true }), () => fsp.rename(p("from"), p("to")),
    "Same-directory overwrite rename versus guarded move.", { before: () => prepareMove("from", "to", true),
      verify: () => { absent("from")(); content("to")(); } });
  if (selectMove) {
    fs.mkdirSync(p("move-source"));
    fs.mkdirSync(p("move-target"));
    add("move-separate-parents", () => root.move("move-source/from", "move-target/to", { overwrite: true }),
      () => fsp.rename(p("move-source/from"), p("move-target/to")),
      "Overwrite move between distinct parents; guards must remain independent.", {
        before: () => prepareMove("move-source/from", "move-target/to", true),
        verify: () => { absent("move-source/from")(); content("move-target/to")(); },
      });
    if (api.getFsSafeNativeConfig().mode !== "off") {
      add("move-no-clobber", () => root.move("from", "to"), () => fsp.rename(p("from"), p("to")),
        "Absent destination; fs-safe preserves atomic no-replace while raw Node rename can overwrite a racing destination.", {
          before: () => prepareMove("from", "to", false),
          verify: () => { absent("from")(); content("to")(); },
        });
    }
  }
  for (const sync of [false, true]) {
    add(`mkdir${sync ? "-sync" : ""}`, sync ? () => api.createDirectorySync(p("new-dir")) : () => root.mkdir("new-dir"),
      sync ? () => fs.mkdirSync(p("new-dir")) : () => fsp.mkdir(p("new-dir")),
      `${sync ? "Standalone createDirectorySync" : "Root.mkdir"} versus ordinary mkdir in an existing parent; guarded ancestry and identity checks are extra.`,
      { sync, verify: () => assert(fs.statSync(p("new-dir")).isDirectory()), after: () => fs.rmdirSync(p("new-dir")) });
  }
  add("mkdir-recursive", () => root.mkdir("new-tree/a/b"), () => fsp.mkdir(p("new-tree/a/b"), { recursive: true }),
    "Three missing components; guarded per-component creation versus recursive Node mkdir.", {
      verify: () => assert(fs.statSync(p("new-tree/a/b")).isDirectory()),
      after: () => fs.rmSync(p("new-tree"), { recursive: true }),
    });
  // These successful calls have no observable side effect. Check refusal once before timing.
  if ("mkdir-existing".includes(filter)) await assert.rejects(() => root.mkdir("input"));
  if ("mkdir-ensureRoot".includes(filter)) {
    fs.mkdirSync(p("stale"));
    const stale = await api.root(p("stale"));
    fs.rmdirSync(p("stale"));
    await assert.rejects(() => stale.ensureRoot());
  }
  add("mkdir-existing", () => root.mkdir("private"), () => fsp.mkdir(p("private"), { recursive: true }),
    "Existing directory; identity and confinement revalidation versus recursive Node mkdir.",
    { verify: () => assert(fs.statSync(p("private")).isDirectory()) });
  add("mkdir-ensureRoot", () => root.ensureRoot(), () => fsp.mkdir(workspace, { recursive: true }),
    "Existing Root revalidation versus recursive Node mkdir.", { verify: () => assert(fs.statSync(workspace).isDirectory()) });
  add("mkdir-standalone", () => api.createDirectory(p("new-dir")), () => fsp.mkdir(p("new-dir")),
    "Standalone createDirectory with guarded parent and child identities.", {
      verify: () => assert(fs.statSync(p("new-dir")).isDirectory()), after: () => fs.rmdirSync(p("new-dir")),
    });
  for (const count of [1000, 50000]) {
    const rel = `tree-${count}`;
    if (!["list", "walk", "walkDirectory", "walkDirectorySync"].some((name) => `${name}-${count}`.includes(filter))) continue;
    fs.mkdirSync(p(rel));
    for (let i = 0; i < count; i++) fs.writeFileSync(path.join(p(rel), String(i)), "");
    const verify = (result) => assert.equal(typeof result === "number" ? result : (Array.isArray(result) ? result : result.entries).length, count);
    const iterations = count === 1000 ? 5 : 1;
    add(`list-${count}`, () => root.list(rel), () => fsp.readdir(p(rel)),
      "Flat directory; Node returns unsorted names; Root also sorts and validates names and confinement.", { iterations, verify });
    add(`walk-${count}`, async () => { let n = 0; for await (const _entry of root.walk(rel, { symlinkPolicy: "skip" })) n++; return n; },
      async () => { let n = 0; for (const entry of await fsp.readdir(p(rel), { withFileTypes: true })) { fs.lstatSync(path.join(p(rel), entry.name)); n++; } return n; },
      "Flat tree; raw Dirents plus lstatSync per file for size metadata versus Root's confined metadata walk.", { iterations, verify });
    for (const sync of [false, true]) {
      add(`walkDirectory${sync ? "Sync" : ""}-${count}`, () => api[sync ? "walkDirectorySync" : "walkDirectory"](p(rel)),
        () => sync ? fs.readdirSync(p(rel), { withFileTypes: true }) : fsp.readdir(p(rel), { withFileTypes: true }),
        "Flat tree; raw Dirents versus standalone guarded directory walk (no recursive-directory workload).", { sync, iterations, verify });
    }
  }
  const digest = createHash("sha256").update(data).digest("hex");
  for (const sync of [false, true]) {
    add(`hash${sync ? "-sync" : ""}`, () => api[sync ? "sha256FileSync" : "sha256File"](p("input")),
      sync ? () => createHash("sha256").update(fs.readFileSync(p("input"))).digest("hex") : async () => createHash("sha256").update(await fsp.readFile(p("input"))).digest("hex"),
      "23-byte file; Node reads all bytes then hashes; fs-safe streams/hashes with file checks.",
      { sync, verify: (result) => assert.equal(typeof result === "string" ? result : result.digest, digest) });
  }
  add("json-store-read", () => store.read(), async () => JSON.parse(await fsp.readFile(p("private/state"), "utf8")),
    "Private existing JSON file; fs-safe additionally checks permissions and file identity.", { verify: verifyJson });
  const increment = value => ({ ...value, count: value.count + 1 });
  add("json-store-update", () => store.update(increment), async () => {
    const value = JSON.parse(await fsp.readFile(p("private/state"), "utf8"));
    await fsp.writeFile(p("private/state"), JSON.stringify(increment(value)));
  }, "Increment a counter with a read and write. The store serializes and publishes atomically without durability or sidecar locking.", {
    before: () => fs.writeFileSync(p("private/state"), data),
    verify: () => assert.deepEqual(JSON.parse(fs.readFileSync(p("private/state"), "utf8")), increment(json)),
  });
  const lockOptions = { payload: () => ({ pid: process.pid }), timeoutMs: 1000 };
  for (const sync of [false, true]) {
    const suffix = sync ? "-sync" : "";
    const acquire = () => api[sync ? "acquireFileLockSync" : "acquireFileLock"](p("resource"), lockOptions);
    const rawAcquire = sync ? () => fs.openSync(p("raw.lock"), "wx") : () => fsp.open(p("raw.lock"), "wx");
    const rawRelease = sync ? (fd) => { fs.closeSync(fd); fs.unlinkSync(p("raw.lock")); }
      : async (handle) => { await handle.close(); await fsp.unlink(p("raw.lock")); };
    add(`lock-acquire${suffix}`, acquire, rawAcquire,
      "Uncontended existing parent; Node exclusive open only, no owner record or fsync; fs-safe adds ownership/recovery protocol (sync acquisition fsyncs). Release excluded.",
      { sync, verify: (_, role) => assert(fs.existsSync(p(role === "safe" ? "resource.lock" : "raw.lock"))),
        after: (result, role) => role === "safe" ? result.release() : rawRelease(result) });
    add(`lock-release${suffix}`, (handle) => handle.release(), rawRelease,
      "Close/unlink of an already acquired lock; Node lacks ownership verification. Acquisition excluded.",
      { sync, before: (role) => role === "safe" ? acquire() : rawAcquire(),
        verify: (_, role) => absent(role === "safe" ? "resource.lock" : "raw.lock")() });
    const tempOptions = { rootDir: p("private"), prefix: "w-", cleanupSafety: "compatible" };
    const tempCreate = () => api[sync ? "tempWorkspaceSync" : "tempWorkspace"](tempOptions);
    const rawTemp = sync ? () => fs.mkdtempSync(p("private/w-")) : () => fsp.mkdtemp(p("private/w-"));
    const rawCleanup = sync ? (dir) => fs.rmdirSync(dir) : (dir) => fsp.rmdir(dir);
    add(`temp-create${suffix}`, tempCreate, rawTemp,
      "Empty workspace under an existing private parent; Node mkdtemp versus owned workspace with ancestry checks. Cleanup excluded.",
      { sync, verify: (result, role) => assert(fs.statSync(role === "safe" ? result.dir : result).isDirectory()),
        after: (result, role) => role === "safe" ? result.cleanup() : rawCleanup(result) });
    add(`temp-cleanup${suffix}`, (temp) => temp.cleanup(), rawCleanup,
      "Empty workspace; Node rmdir versus guarded ownership, quarantine and bounded cleanup (compatible safety). Creation excluded.",
      { sync, before: (role) => role === "safe" ? tempCreate() : rawTemp(),
        verify: (_, role, input) => assert(!fs.existsSync(role === "safe" ? input.dir : input)) });
    add(`temp-cleanup-populated${suffix}`, (temp) => temp.cleanup(),
      sync ? (dir) => fs.rmSync(dir, { recursive: true }) : (dir) => fsp.rm(dir, { recursive: true }),
      "Workspace with one nested file; includes the nonempty empty-removal attempt before guarded recursive cleanup. Creation excluded.",
      { sync, before: async (role) => {
          const temp = await (role === "safe" ? tempCreate() : rawTemp());
          const dir = role === "safe" ? temp.dir : temp;
          fs.mkdirSync(path.join(dir, "nested"));
          fs.writeFileSync(path.join(dir, "nested", "owned"), data);
          return temp;
        }, verify: (_, role, input) => assert(!fs.existsSync(role === "safe" ? input.dir : input)) });
  }
  for (const kind of ["zip", "tar"]) {
    if (!`extract-${kind}`.includes(filter)) continue;
    const source = p(`archive-${kind}`);
    fs.mkdirSync(source);
    const names = Array.from({ length: 10 }, (_, i) => `file-${i}.json`);
    const zip = new JSZip();
    for (const name of names) { fs.writeFileSync(path.join(source, name), data); zip.file(name, data); }
    const archivePath = p(`fixture.${kind}`);
    if (kind === "zip") fs.writeFileSync(archivePath, await zip.generateAsync({ type: "nodebuffer", compression: "STORE" }));
    else await createTar({ cwd: source, file: archivePath, portable: true, noMtime: true }, names);
    const destDir = p(`extract-${kind}`);
    const raw = kind === "tar" ? () => extractTar({ file: archivePath, cwd: destDir }) : async () => {
      const loaded = await JSZip.loadAsync(await fsp.readFile(archivePath));
      for (const name of names) await fsp.writeFile(path.join(destDir, name), await loaded.file(name).async("nodebuffer"));
    };
    add(`extract-${kind}`, () => api.extractArchive({ archivePath, destDir, kind, durable: false }), raw,
      `Ten flat 23-byte files; ${kind === "zip" ? "JSZip load/decode plus Node writes" : "tar package extract"} versus guarded extraction. No native Node archive API; trusted synthetic names only; durability disabled.`,
      { iterations: 2, before: () => fs.mkdirSync(destDir), verify: () => {
        assert.deepEqual(fs.readdirSync(destDir).sort(), names.slice().sort());
        for (const name of names) assert.deepEqual(fs.readFileSync(path.join(destDir, name)), data);
      }, after: () => fs.rmSync(destDir, { recursive: true }) });
  }
  return cases;
}

// Keep each arm's fixture hooks and verification attached to its own fs-safe call.
export function compareNodeBaselineCases(candidate, baseline) {
  assert.deepEqual(candidate.map(row => row.operation), baseline.map(row => row.operation));
  return candidate.map((row, index) => {
    const original = baseline[index];
    assert.equal(row.sync, original.sync);
    const select = implementation => implementation === "safe" ? row : original;
    return {
      ...row,
      raw: original.safe,
      before: implementation => select(implementation).before?.("safe"),
      verify: (output, implementation, input) => select(implementation).verify(output, "safe", input),
      after: (output, implementation, input) => select(implementation).after?.(output, "safe", input),
      caveat: "Both arms use fs-safe; baseline and candidate have separate equivalent fixtures. " + (row.caveat ?? ""),
    };
  });
}
