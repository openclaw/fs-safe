import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeBudgetSyscalls, isRuntimeClockProbe } from "./native-call-budget-trace.mjs";

const script = fileURLToPath(import.meta.url);
const operation = process.argv.includes("--operation") ? process.argv[process.argv.indexOf("--operation") + 1] : "mkdir";
const depth = process.argv.includes("--depth") ? Number(process.argv[process.argv.indexOf("--depth") + 1]) : 1;
assert([1, 8, 32].includes(depth));
const nestedPath = [...Array(depth).fill("nested"), "child"].join(path.sep);
const creationOperation = operation === "appendCreate" ? "append" : operation === "openWritableCreate" ? "openWritable" : undefined;
const creationDepth = process.argv.includes("--creation-depth") ? Number(process.argv[process.argv.indexOf("--creation-depth") + 1]) : 0;
assert([0, 1, 8].includes(creationDepth));
const creationPath = [...Array(creationDepth).fill("nested"), "child"].join(path.sep);
assert(["mkdirNested", "appendCreate", "openWritableCreate", "mkdir", "ensureRoot", "remove", "move", "append", "openWritable", "create", "write", "tempWorkspace"].includes(operation));
if (process.argv.includes("--child")) {
  if (process.argv.includes("--metadata-profile")) {
    const { metadataPromiseOverhead } = await import("./native-call-budget-resources.mjs");
    console.log(JSON.stringify({ metadataOverhead: metadataPromiseOverhead(1) }));
  }
  const { configureFsSafeNative, root } = await import("../dist/index.js");
  const { getNativeBinding } = await import("../dist/native.js");
  const { tempWorkspace } = await import("../dist/temp.js");
  configureFsSafeNative({ mode: "require" });
  assert(getNativeBinding("openBeneath", "mkdirChildBeneath"));
  // Keep the Linux path depth constant for deterministic canonicalization counts.
  const temporary = fs.mkdtempSync(path.join(process.platform === "linux" ? "/tmp" : os.tmpdir(), "fs-safe-native-budget-"));
  try {
    const safe = await root(temporary);
    if (operation === "mkdirNested") fs.mkdirSync(path.join(temporary, path.dirname(nestedPath)), { recursive: true });
    if (creationOperation) fs.mkdirSync(path.join(temporary, path.dirname(creationPath)), { recursive: true });
    for (const mode of ["off", "require", "auto"]) {
      configureFsSafeNative({ mode });
      const prepare = () => { if (!["mkdirNested", "appendCreate", "openWritableCreate", "mkdir", "ensureRoot", "create", "tempWorkspace"].includes(operation)) fs.writeFileSync(path.join(temporary, "child"), "payload", operation === "write" ? { mode: 0o600 } : undefined); };
      const perform = () => {
        if (operation === "appendCreate") return safe.append(creationPath, "data", { durable: false });
        if (operation === "openWritableCreate") return safe.openWritable(creationPath, { writeMode: "append" });
        if (operation === "tempWorkspace") return tempWorkspace({ rootDir: temporary, prefix: "child" });
        if (operation === "ensureRoot") return safe.ensureRoot();
        if (operation === "mkdirNested") return safe.mkdir(nestedPath);
        if (operation === "mkdir") return safe.mkdir("child");
        if (operation === "remove") return safe.remove("child");
        if (operation === "append") return safe.append("child", "data", { durable: false });
        if (operation === "openWritable") return safe.openWritable("child", { writeMode: "append" });
        if (operation === "create") return safe.create("child", "data", { durable: false });
        if (operation === "write") return safe.write("child", "data", { durable: false });
        return safe.move("child", "target", { overwrite: true });
      };
      const cleanup = result => {
        if (operation === "appendCreate") return fs.unlinkSync(path.join(temporary, creationPath));
        if (operation === "openWritableCreate") return result.handle.close().then(() => fs.unlinkSync(path.join(temporary, creationPath)));
        if (operation === "tempWorkspace") return result.cleanup();
        if (operation === "mkdirNested") fs.rmdirSync(path.join(temporary, nestedPath));
        if (operation === "mkdir") fs.rmdirSync(path.join(temporary, "child"));
        if (operation === "create") fs.unlinkSync(path.join(temporary, "child"));
        if (operation === "move") fs.unlinkSync(path.join(temporary, "target"));
        if (operation === "openWritable") return result.handle.close();
      };
      // Async traversal and staging allocate on libuv workers. Warm the default
      // pool before counting so per-thread allocator CPU probes stay outside
      // the operation, just like the original native/Node startup warm-up.
      for (let warmup = 0; warmup < 4; warmup++) {
        prepare();
        const warm = await perform();
        await cleanup(warm);
      }
      const resources = {};
      const hook = createHook({ init(_id, type) { resources[type] = (resources[type] ?? 0) + 1; } });
      prepare();
      fs.writeSync(2, `BUDGET_START ${operation === "mkdirNested" ? "mkdir" : (creationOperation ?? operation)} ${mode}\n`);
      hook.enable();
      const result = await perform();
      hook.disable();
      fs.writeSync(2, `BUDGET_END ${operation === "mkdirNested" ? "mkdir" : (creationOperation ?? operation)} ${mode}\n`);
      await cleanup(result);
      console.log(JSON.stringify({ operation, mode, resources }));
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
} else {
  const trace = process.platform === "linux" && !process.argv.includes("--resources-only");
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-native-counts-"));
  let succeeded = false;
  try {
    const tracePath = path.join(temporary, "trace");
    const child = spawnSync(trace ? "strace" : process.execPath, trace ? [
      "-f", "-yy", "-s", "256", "-o", tracePath,
      "-e", "trace=%file,read,write,pread64,pwrite64,readv,writev,preadv,pwritev,preadv2,pwritev2,close,fstat,fsync,fdatasync,getdents64,lseek,copy_file_range,sendfile,fcntl,ftruncate,fchmod,fchown,flock,ioctl",
      process.execPath, script, "--child", "--metadata-profile", "--operation", operation, "--depth", String(depth), "--creation-depth", String(creationDepth),
    ] : [script, "--child", "--metadata-profile", "--operation", operation, "--depth", String(depth), "--creation-depth", String(creationDepth)], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    const [profile, ...rows] = child.stdout.trim().split("\n").map(line => JSON.parse(line));
    assert.ok(profile.metadataOverhead === 0 || profile.metadataOverhead === 2);
    assert.deepEqual(rows.map(row => row.mode), ["off", "require", "auto"]);
    if (trace) {
      let current;
      const counts = {};
      for (const line of fs.readFileSync(tracePath, "utf8").split("\n")) {
        const marker = /BUDGET_(START|END) (?:mkdir|ensureRoot|remove|move|append|openWritable|create|write|tempWorkspace) (off|require|auto)/.exec(line);
        if (marker) {
          current = marker[1] === "START" ? marker[2] : undefined;
          if (current) counts[current] = {};
          continue;
        }
        if (!current || /anon_inode:\[(?:eventfd|eventpoll)\]|pipe:\[/.test(line) || isRuntimeClockProbe(line)) continue;
        const syscall = /^\d+\s+(\w+)\(/.exec(line)?.[1];
        if ((syscall === "read" || syscall === "write") && !/\(\d+<\//.test(line)) continue;
        if (syscall) counts[current][syscall] = (counts[current][syscall] ?? 0) + 1;
      }
      for (const row of rows) row.syscalls = counts[row.mode];
    }
    for (const row of rows) {
      // Existing root guards now await lstat: eleven extra promises each. The
      // portable pinned writer also offloads its directory guard (+nine).
      // Native direct mkdir and missing-file creation retain their own admission.
      const rootObservations = process.platform === "win32" ? 0
        : operation === "move" ? 6
        : ["create", "write"].includes(operation) ? 2
        : ["mkdir", "mkdirNested", "ensureRoot"].includes(operation) || creationOperation
          ? row.mode === "require" ? 0 : 1
        : ["remove", "append", "openWritable"].includes(operation) ? 1 : 0;
      const directoryObservations = process.platform !== "win32" && row.mode === "off" &&
        ["create", "write"].includes(operation) ? 1 : 0;
      const admissionMetadata = rootObservations + directoryObservations;
      // Keep historical resource fixtures and all syscall fixtures unchanged;
      // normalize only these explicit offloads and the child runtime's measured metadata overhead.
      const metadataCalls = admissionMetadata + (process.platform === "win32" ? 0
        : operation === "mkdirNested" ? (row.mode === "require" ? 0 : depth + 2)
        : creationOperation ? (row.mode === "require" ? 0 : 6 + 2 * creationDepth)
        : operation === "mkdir" ? (row.mode === "require" ? 0 : 2)
        : operation === "ensureRoot" ? (row.mode === "require" ? 0 : 1)
        : operation === "move" ? 16
        : ["append", "openWritable", "create", "write"].includes(operation) ? 6 : 0);
      const resources = { ...row.resources,
        PROMISE: row.resources.PROMISE - profile.metadataOverhead * metadataCalls -
          11 * rootObservations - 9 * directoryObservations,
      };
      if (admissionMetadata) {
        resources.FSREQPROMISE -= admissionMetadata;
        if (resources.FSREQPROMISE === 0) delete resources.FSREQPROMISE;
      }
      if (process.argv.includes("--record")) { console.log(JSON.stringify(row)); continue; }
      if (operation === "mkdirNested") {
        const fixture = JSON.parse(fs.readFileSync(new URL("../test/fixtures/native-mkdir-budget.json", import.meta.url), "utf8"));
        const expected = fixture[String(depth)][process.env.FS_SAFE_TEST_NO_OPENAT2 === "1" ? "fallback" : "normal"][row.mode];
        const expectedResources = process.platform === "win32" && row.mode !== "require"
          ? { PROMISE: expected.resources.PROMISE - (16 + 5 * depth) } : expected.resources;
        assert.deepEqual(resources, expectedResources, `${row.mode} nested mkdir resources, depth ${depth}`);
        if (trace) {
          const aliases = { mkdir: "mkdirat", readlink: "readlinkat" };
          const syscalls = process.arch === "arm64"
            ? Object.fromEntries(Object.entries(expected.syscalls).map(([name, count]) => [aliases[name] ?? name, count]))
            : expected.syscalls;
          assert.deepEqual(row.syscalls, syscalls, `${row.mode} nested mkdir syscalls, depth ${depth}`);
        }
        console.log(JSON.stringify({ ...row, depth }));
        continue;
      }
      if (creationOperation) {
        const fixturePath = new URL("../test/fixtures/native-file-creation-budget.json", import.meta.url);
        const fixtures = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
        const platform = process.platform === "win32" ? "win32" : "posix";
        const expected = fixtures[platform][operation][String(creationDepth)][process.env.FS_SAFE_TEST_NO_OPENAT2 === "1" ? "fallback" : "normal"][row.mode];
        if (process.argv.includes("--update")) {
          expected.resources = resources;
          if (trace) expected.syscalls = canonicalizeBudgetSyscalls(row.syscalls, process.arch);
          fs.writeFileSync(fixturePath, `${JSON.stringify(fixtures, null, 2)}\n`);
        }
        assert.deepEqual(resources, expected.resources, `${row.mode} ${operation} resources at depth ${creationDepth}`);
        if (trace) {
          const aliases = { readlink: "readlinkat", mkdir: "mkdirat" };
          const syscalls = process.arch === "arm64"
            ? Object.fromEntries(Object.entries(expected.syscalls).map(([name, count]) => [aliases[name] ?? name, count]))
            : expected.syscalls;
          assert.deepEqual(row.syscalls, syscalls, `${row.mode} ${operation} syscalls at depth ${creationDepth}`);
        }
        console.log(JSON.stringify({ ...row, creationDepth }));
        continue;
      }
      if (operation === "tempWorkspace") {
        const expectedResources = row.mode === "off"
          ? {"PROMISE": 11, "FSREQPROMISE": 1} : {"PROMISE": 6};
        assert.deepEqual(resources, expectedResources, `${row.mode} temp creation resources`);
        if (trace) {
          const expected = row.mode === "off" ? {"statx": 14, "readlink": 8, "openat": 2, "mkdir": 1, "close": 1}
            : process.env.FS_SAFE_TEST_NO_OPENAT2 === "1" ? {"statx": 16, "readlink": 10, "openat": 3, "mkdirat": 1, "newfstatat": 3, "fstat": 5, "close": 2} : {"statx": 16, "readlink": 10, "openat": 1, "openat2": 2, "close": 1, "mkdirat": 1};
          const aliases = { mkdir: "mkdirat", readlink: "readlinkat" };
          const architectureExpected = process.arch === "arm64"
            ? Object.fromEntries(Object.entries(expected).map(([name, count]) => [aliases[name] ?? name, count]))
            : expected;
          assert.deepEqual(row.syscalls, architectureExpected, `${row.mode} temp creation filesystem syscalls`);
        }
        console.log(JSON.stringify(row));
        continue;
      }
      const promises = { ensureRoot: [21, 5], mkdir: [21, 5], remove: [32, 27], move: [82, 73], append: [66, 62], openWritable: [36, 32] }[operation];
      const publication = operation === "create" || operation === "write";
      const publicationResources = {
        create: {
          off: {
            PROMISE: 102,
            FSREQPROMISE: 2,
            FILEHANDLE: 1,
            FILEHANDLECLOSEREQ: 1
          },
          require: {
            PROMISE: 103,
            undefined: 2,
            FSREQCALLBACK: 1
          }
        },
        write: {
          off: {
            PROMISE: 143,
            FSREQPROMISE: 4,
            FILEHANDLE: 2,
            FILEHANDLECLOSEREQ: 2
          },
          require: {
            PROMISE: 132,
            undefined: 2,
            FSREQCALLBACK: 1,
            FSREQPROMISE: 1,
            FILEHANDLE: 1,
            FILEHANDLECLOSEREQ: 1
          }
        }
      };
      const expectedResources = publication
        ? publicationResources[operation][row.mode === "off" ? "off" : "require"]
        : (operation === "mkdir" || operation === "ensureRoot")
          ? { PROMISE: promises[row.mode === "require" ? 1 : 0] }
        : row.mode === "require"
          ? { PROMISE: promises[1] }
          : { PROMISE: promises[0], FSREQPROMISE: 1 };
      if (operation === "append" || operation === "openWritable") {
        expectedResources.FSREQPROMISE = operation === "append" ? 2 : 1;
        expectedResources.FILEHANDLE = 1;
        if (operation === "append") expectedResources.FILEHANDLECLOSEREQ = 1;
      }
      // Windows retains the parent scheduling; only POSIX traversal adds these resources.
      const traversalResources = process.platform === "win32" ? undefined
        : operation === "mkdir" ? (row.mode === "require" ? undefined : [16, 2])
        : operation === "ensureRoot" ? (row.mode === "require" ? undefined : [7, 1])
        : operation === "move" ? [117, 17]
        : operation === "create" ? [49, 7]
        : ["append", "openWritable", "write"].includes(operation) ? [41, 7] : undefined;
      if (traversalResources) {
        expectedResources.PROMISE += traversalResources[0];
        expectedResources.FSREQPROMISE = (expectedResources.FSREQPROMISE ?? 0) + traversalResources[1];
      }
      assert.deepEqual(resources, expectedResources, `${row.mode} ${operation} async resources`);
      if (trace) {
        let expected = row.mode !== "require"
          ? { statx: 9, readlink: 14, mkdir: 1 }
          : process.env.FS_SAFE_TEST_NO_OPENAT2 === "1"
            ? { statx: 4, openat: 3, fstat: 11, readlink: 6, newfstatat: 6, mkdirat: 1, close: 3 }
            : { statx: 4, openat: 1, fstat: 6, readlink: 6, newfstatat: 3, mkdirat: 1, openat2: 1, close: 2 };
        if (operation === "ensureRoot") expected = row.mode === "require"
          ? {"statx": 1, "openat": 1, "fstat": 1, "readlink": 2, "newfstatat": 2, "close": 1}
          : {"statx": 3, "readlink": 2};
        if (operation === "remove") expected = row.mode === "require"
          ? { statx: 6, readlink: 6, openat: 1, newfstatat: 2, unlinkat: 1, close: 1 }
          : { statx: 6, readlink: 6, unlink: 1 };
        if (operation === "move") expected = row.mode === "require"
          ? { statx: 31, readlink: 6, openat: 1, newfstatat: 1, renameat: 1, close: 1 }
          : { statx: 28, readlink: 8, rename: 1 };
        // Public writable receipts derive numeric metadata from the exact fstat.
        if (operation === "append") expected = row.mode === "require"
          ? {"statx": 14, "readlink": 6, "openat": 1, "write": 1, "close": 1}
          : {"statx": 13, "readlink": 8, "openat": 1, "write": 1, "close": 1};
        if (operation === "openWritable") expected = row.mode === "require"
          ? {"statx": 14, "readlink": 6, "openat": 1}
          : {"statx": 13, "readlink": 8, "openat": 1};
        if (operation === "create") expected = row.mode === "off"
          ? { statx: 23, readlink: 13, openat: 1, write: 1, fchmod: 1, close: 1 }
          : {statx: 20, readlink: 13, openat: 2, fcntl: 1, newfstatat: 10, fstat: 10, fchmod: 1, write: 1, renameat2: 1, close: 3};
        if (operation === "write") expected = row.mode === "off"
          ? { statx: 27, readlink: 16, openat: 2, close: 2, write: 1, fchmod: 1, rename: 1 }
          : {statx: 21, readlink: 16, openat: 3, close: 6, fcntl: 3, newfstatat: 10, fstat: 10, fchmod: 1, write: 1, renameat: 1};
        // Linux arm64 exposes the *at variants for these libc pathname calls.
        const aliases = { mkdir: "mkdirat", readlink: "readlinkat", unlink: "unlinkat", rename: "renameat" };
        const architectureExpected = process.arch === "arm64"
          ? Object.fromEntries(Object.entries(expected).map(([name, count]) => [aliases[name] ?? name, count]))
          : expected;
        assert.deepEqual(row.syscalls, architectureExpected, `${row.mode} ${operation} filesystem syscalls`);
      }
      console.log(JSON.stringify(row));
    }
    succeeded = true;
  } finally {
    if (succeeded || !trace) fs.rmSync(temporary, { recursive: true, force: true });
    else console.error(`Failed syscall trace retained at ${path.join(temporary, "trace")}`);
  }
}
