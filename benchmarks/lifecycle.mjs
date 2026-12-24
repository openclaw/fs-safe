import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { create as createTar } from "tar";
import { applyBenchmarkPrivateWindowsAcl } from "./windows-private-directory.mjs";

function verifyTree(directory, files, fixtureDirectories = []) {
  const directories = new Set(fixtureDirectories);
  for (const name of files.keys()) {
    for (let parent = path.posix.dirname(name); parent !== "."; parent = path.posix.dirname(parent)) {
      directories.add(parent);
    }
  }
  const entries = fs.readdirSync(directory, { recursive: true, withFileTypes: true });
  assert.equal(entries.length, directories.size + files.size, "Unexpected output entry count");
  for (const entry of entries) {
    const filename = path.join(entry.parentPath, entry.name);
    const name = path.relative(directory, filename).split(path.sep).join("/");
    if (directories.has(name)) assert(entry.isDirectory(), name);
    else {
      assert(entry.isFile() && files.has(name), name);
      assert.deepEqual(fs.readFileSync(filename), files.get(name), name);
    }
  }
}

export async function workloads(api, workspace, args) {
  applyBenchmarkPrivateWindowsAcl(api, workspace);
  const root = await api.root(workspace);
  const file = name => path.join(workspace, name);
  const rows = [];
  const selected = name => name.includes(args.filter);
  function add(operation, safe, options) {
    if (selected(operation)) rows.push({ operation, safe, ...options });
  }

  const data = Buffer.from('{"ok":true}\n');
  fs.writeFileSync(file("input"), data);
  add("Root.read", () => root.read("input"), {
    verify: result => assert.deepEqual(result.buffer, data),
  });
  add("Root.readBytes", () => root.readBytes("input"), {
    verify: result => assert.deepEqual(result, data),
  });
  add("Root.readJson", () => root.readJson("input"), {
    verify: result => assert.deepEqual(result, { ok: true }),
  });
  add("Root.open", () => root.open("input"), {
    verify: result => assert.deepEqual(fs.readFileSync(result.handle.fd), data),
    after: result => result?.handle.close(),
  });
  for (const durable of [true, false]) {
    for (const method of ["write", "append", "copyIn", "create"]) {
      const input = method === "copyIn" ? file("input") : data;
      const expected = method === "append" ? Buffer.concat([data, data]) : data;
      add(`Root.${method}/durable=${durable}`, () => root[method]("output", input, { durable }), {
        before: () => {
          if (method === "create") fs.rmSync(file("output"), { force: true });
          else fs.writeFileSync(file("output"), method === "append" ? data : "old");
        },
        verify: () => assert.deepEqual(fs.readFileSync(file("output")), expected),
      });
    }
  }

  for (const sync of [false, true]) {
    const name = sync ? "acquireFileLockSync" : "acquireFileLock";
    const sidecar = file("state.lock");
    const options = { payload: () => ({ pid: process.pid }), timeoutMs: 1000 };
    const acquire = () => api[name](file("state"), options);
    const held = () => assert.equal(JSON.parse(fs.readFileSync(sidecar, "utf8")).pid, process.pid);
    const released = () => assert(!fs.existsSync(sidecar));
    add(name, acquire, {
      sync, before: released, verify: held,
      after: async lock => { await lock?.release(); released(); },
    });
    add(sync ? "FileLockSyncHandle.release" : "FileLockHandle.release", lock => lock.release(), {
      sync, before: async () => {
        const lock = await acquire();
        held();
        return lock;
      },
      verify: released,
    });
  }

  const orders = ["filesystem", "sorted"];
  if (orders.some(order => selected(`Root.walk/1000/${order}`))) {
    for (let i = 0; i < 1000; i++) {
      const directory = file(`tree/group-${i % 20}`);
      if (i < 20) fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, `file-${i}`), data);
    }
    for (const order of orders) {
      add(`Root.walk/1000/${order}`, async () => {
        const entries = [];
        for await (const entry of root.walk("tree", { order, symlinkPolicy: "skip" })) entries.push(entry);
        return entries;
      }, {
        iterations: 1,
        verify: entries => {
          assert.equal(entries.length, 1020);
          const files = entries.filter(entry => entry.kind === "file" && entry.size === data.length);
          assert.equal(new Set(files.map(entry => entry.relativePath)).size, 1000);
        },
      });
    }
  }

  const shape = args["copy-shape"];
  const source = file("copy-source");
  const target = file("copy-target");
  const copies = [];
  for (const concurrency of args["copy-concurrency"] ?? [undefined]) {
    for (const clone of ["auto", "never", "always"]) {
      const name = `copyTree/${clone}/${shape}` + (concurrency ? `/workers=${concurrency}` : "");
      if (selected(name)) copies.push({ name, clone, concurrency });
    }
  }
  if (copies.length) {
    const backend = api.probeTreeClone(workspace);
    if (backend) await api.createCloneSource(source);
    else fs.mkdirSync(source);
    const directories = shape === "mixed" ? ["empty", "nested"] : ["empty"];
    for (const name of directories) fs.mkdirSync(path.join(source, name));
    const files = new Map();
    if (shape === "mixed") files.set("payload", Buffer.alloc(1024 * 1024, 0x5a));
    for (let i = 0; shape !== "empty" && i < args["copy-files"]; i++) {
      const name = shape === "nested" ? `directory-${i}/file`
        : shape === "mixed" && i % 2 ? `nested/file-${i}` : `file-${i}`;
      files.set(name, Buffer.alloc(args["copy-file-bytes"], i % 251 + 1));
    }
    for (const [name, bytes] of files) {
      fs.mkdirSync(path.dirname(path.join(source, name)), { recursive: true });
      fs.writeFileSync(path.join(source, name), bytes);
    }
    for (const { name, clone, concurrency } of copies) {
      if (clone === "always" && !backend) continue;
      add(name, () => api.copyTree(source, target, { clone, concurrency }), {
        iterations: 1,
        verify: () => verifyTree(target, files, directories),
        after: () => fs.rmSync(target, { recursive: true, force: true }),
      });
    }
  }

  for (const kind of ["tar", "gzip", "zip"]) {
    const operation = `extractArchive/${kind}`;
    if (!selected(operation)) continue;
    const archivePath = file(`package.${kind === "gzip" ? "tgz" : kind}`);
    const destDir = file("unpacked");
    const zip = new JSZip();
    const files = new Map();
    for (let i = 0; i < 100; i++) {
      const name = `package/lib/group-${i % 10}/file-${i}.js`;
      const bytes = Buffer.alloc([200, 1024, 4096, 16384, 65536][i % 5], i);
      files.set(name, bytes);
      if (kind === "zip") zip.file(name, bytes);
      else {
        fs.mkdirSync(path.dirname(file(name)), { recursive: true });
        fs.writeFileSync(file(name), bytes);
      }
    }
    if (kind === "zip") fs.writeFileSync(archivePath, await zip.generateAsync({ type: "nodebuffer" }));
    else await createTar({ cwd: workspace, file: archivePath, portable: true, gzip: kind === "gzip" }, [...files.keys()]);
    add(operation, () => api.extractArchive({ archivePath, destDir, durable: false }), {
      iterations: 1,
      before: () => fs.mkdirSync(destDir),
      verify: () => verifyTree(destDir, files),
      after: () => fs.rmSync(destDir, { recursive: true, force: true }),
    });
  }
  return rows;
}
