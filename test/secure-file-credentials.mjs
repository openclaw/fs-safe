import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const payload = Buffer.from("synthetic fixture\n");
const otherUid = 61001;
const cases = [
  { name: "equal owner" },
  { name: "effective owner", split: true },
  { name: "real-only owner, bounded", split: true, refuse: true },
  { name: "real-only owner, unbounded", split: true, refuse: true, unbounded: true },
];

function checkCredentials(real, effective, gid) {
  const fields = Object.fromEntries(readFileSync("/proc/self/status", "utf8")
    .trim().split("\n").map(line => line.split(/:\s*/u)));
  assert.deepEqual(fields.Uid.split(/\s+/u).map(Number), [real, effective, effective, effective]);
  assert.deepEqual(fields.Gid.split(/\s+/u).map(Number), [gid, gid, gid, gid]);
  assert.equal(fields.Groups, "");
  assert.equal(fields.NoNewPrivs, "1");
  for (const key of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
    assert.match(fields[key], /^0+$/u);
  }
}

if (process.argv.length === 2) {
  const uid = process.getuid();
  const gid = process.getgid();
  assert.ok(uid > 0 && uid !== otherUid && gid > 0);
  for (const [index, scenario] of cases.entries()) {
    test(scenario.name, t => {
      const dir = mkdtempSync(join(tmpdir(), "fs-safe-uid-"));
      t.after(() => rmSync(dir, { recursive: true }));
      const file = join(dir, "fixture");
      writeFileSync(file, payload, { mode: 0o600 });
      if (scenario.refuse) {
        chmodSync(file, 0o640);
        execFileSync("sudo", ["-n", "chown", "-h", `${otherUid}:${gid}`, file]);
      }
      const run = spawnSync("sudo", [
        "-n", "strace", "-f", "-qq", "-P", file, "-e",
        "trace=open,openat,openat2,close,read,readv,pread64,preadv,preadv2,mmap,sendfile,copy_file_range,splice",
        "setpriv", "--ruid", String(scenario.split ? otherUid : uid), "--euid", String(uid),
        "--regid", String(gid), "--clear-groups", "--no-new-privs",
        "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all",
        process.execPath, import.meta.filename, String(index), file, String(uid), String(gid),
      ], { encoding: "utf8", timeout: 30_000 });
      assert.equal(run.status, 0, run.stderr);
      const calls = run.stderr.trim().split("\n");
      assert.match(calls.shift(), /\bopen(?:at2?)?\(.*O_RDONLY.* = \d+$/u);
      assert.match(calls.pop(), /\bclose\(.* = 0$/u);
      if (scenario.refuse) assert.deepEqual(calls, []);
      else assert.ok(calls.some(line => /\b(?:p?read\w*)\(.* = [1-9]\d*$/u.test(line)));
    });
  }
} else {
  const [index, file, uid, gid] = process.argv.slice(2);
  const scenario = cases[index];
  const verify = () => checkCredentials(scenario.split ? otherUid : Number(uid), Number(uid), Number(gid));
  verify();
  const before = statSync(file, { bigint: true });
  assert.ok(before.isFile());
  assert.equal(before.nlink, 1n);
  assert.equal(before.size, BigInt(payload.length));
  assert.equal(before.uid, BigInt(scenario.refuse ? otherUid : uid));
  assert.equal(before.gid, BigInt(gid));
  assert.equal(before.mode & 0o777n, scenario.refuse ? 0o640n : 0o600n);
  const { configureFsSafeNative } = await import("@openclaw/fs-safe/config");
  configureFsSafeNative({ mode: "off" });
  const { readSecureFile } = await import("@openclaw/fs-safe/secure-file");
  verify();
  const read = readSecureFile({
    filePath: file,
    permissions: { allowReadableByOthers: Boolean(scenario.refuse) },
    io: scenario.unbounded ? undefined : { maxBytes: payload.length },
  });
  if (scenario.refuse) await assert.rejects(read, { name: "FsSafeError", code: "not-owned" });
  else assert.deepEqual((await read).buffer, payload);
  verify();
  const after = statSync(file, { bigint: true });
  for (const key of ["dev", "ino", "uid", "gid", "mode", "size", "nlink"]) {
    assert.equal(after[key], before[key]);
  }
}
