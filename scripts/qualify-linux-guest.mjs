import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { checkLinuxGlibc, linuxGlibcFloor } from "./check-linux-glibc.mjs";
import { nativeTargets } from "./native-targets.mjs";

const target = nativeTargets.find((entry) => entry.libc === "glibc" && entry.rust === process.argv[2]);
assert(target && target.cpu === process.arch && process.platform === "linux", "expected the native Linux GNU runner");
const source = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
assert.equal(source, process.env.FS_SAFE_EXPECTED_SOURCE_COMMIT);

execFileSync("cargo", ["zigbuild", "--manifest-path", "posix/Cargo.toml", "--bin", "fs-safe-guest",
  "--locked", "--release", "--target", `${target.rust}.${linuxGlibcFloor}`], { stdio: "inherit" });
const release = resolve("target", target.rust, "release");
const executable = join(release, "fs-safe-guest");
checkLinuxGlibc(executable);
const elf = readFileSync(executable);
assert.equal(elf.subarray(0, 6).toString("hex"), "7f454c460201", "expected 64-bit little-endian ELF");
assert.equal(elf.readUInt16LE(18), target.cpu === "x64" ? 62 : 183, "unexpected ELF machine");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const elfSha256 = digest(elf);

const output = resolve("artifacts/guest");
mkdirSync(output, { recursive: true });
const archive = join(output, `fs-safe-guest-${target.rust}.tar.gz`);
execFileSync("tar", ["-czf", archive, "-C", release, "fs-safe-guest"]);
const archiveSha256 = digest(readFileSync(archive));
const image = "debian:trixie-slim@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f";
const result = execFileSync("docker", ["run", "--rm", "-i", "--network=none", "--read-only",
  "--user", "65534:65534", "--tmpfs", "/work:rw,exec,nosuid,nodev,mode=1777", "--workdir", "/work",
  "--mount", `type=bind,src=${archive},dst=/candidate.tar.gz,readonly`,
  image, "sh", "-eu", "-s", "--", archiveSha256, elfSha256, target.cpu === "x64" ? "amd64" : "arm64"], {
  input: readFileSync(new URL("./test-detached-linux-guest.sh", import.meta.url)),
  stdio: ["pipe", "pipe", "inherit"], encoding: "utf8",
});
const [capabilities, listing, installedElfSha256] = result.trim().split("\0");
const { protocolVersion, operations } = JSON.parse(capabilities);
assert.equal(protocolVersion, 1);
assert(Array.isArray(operations), "expected an array of guest operations");
for (const name of ["read", "readdir", "mkdirp", "write", "create", "copy", "remove"]) {
  assert(operations.includes(name), `missing guest operation: ${name}`);
}
assert.deepEqual(JSON.parse(listing), [{ name: "item", isDirectory: false, isFile: true }]);
assert.equal(installedElfSha256, elfSha256);
const receipt = {
  repository: process.env.GITHUB_REPOSITORY, run: process.env.GITHUB_RUN_ID,
  attempt: process.env.GITHUB_RUN_ATTEMPT, job: process.env.GITHUB_JOB,
  source, target: target.rust, archive: basename(archive), archiveSha256, installedElfSha256,
};
writeFileSync(join(output, "candidate.json"), JSON.stringify(receipt, null, 2) + "\n");
console.log("Detached guest passed all seven operations", receipt);
