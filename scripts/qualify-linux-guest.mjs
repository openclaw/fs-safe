import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkLinuxGlibc, linuxGlibcFloor } from "./check-linux-glibc.mjs";
import { nativeTargets } from "./native-targets.mjs";

const requiredOperations = ["read", "readdir", "mkdirp", "write", "create", "copy", "remove"];
const historicalCapabilities = [1, 3, 4, 5, 6].map((count) => JSON.stringify({
  protocolVersion: 1,
  operations: requiredOperations.slice(0, count),
}));

export function checkDetachedGuestProof(result, expectedDigest, allowHistorical) {
  const fields = result.trimEnd().split("\0");
  assert.equal(fields.length, 3, "malformed detached guest proof");
  const [capabilities, listing, installedDigest] = fields;
  assert.equal(installedDigest, expectedDigest, "detached guest executable digest changed");
  if (allowHistorical && historicalCapabilities.includes(capabilities)) {
    assert.equal(listing, "", "unexpected listing for historical guest");
    return "not-applicable";
  }
  const { protocolVersion, operations } = JSON.parse(capabilities);
  assert.equal(protocolVersion, 1);
  assert(Array.isArray(operations) && operations.every((name) => typeof name === "string"), "expected an array of guest operations");
  for (const name of requiredOperations) {
    assert(operations.includes(name), `missing guest operation: ${name}`);
  }
  assert.deepEqual(JSON.parse(listing), [{ name: "item", isDirectory: false, isFile: true }]);
  return "qualified";
}

function qualifyLinuxGuest() {
  const target = nativeTargets.find((entry) => entry.libc === "glibc" && entry.rust === process.argv[2]);
  assert(target && target.cpu === process.arch && process.platform === "linux", "expected the native Linux GNU runner");
  const [prefix, source] = execFileSync("git", ["rev-parse", "--show-prefix", "HEAD"], {
    encoding: "utf8",
  }).trimEnd().split("\n");
  assert.equal(prefix, "", "expected the guest checkout root");
  assert.equal(source, process.env.FS_SAFE_EXPECTED_SOURCE_COMMIT, "unexpected guest checkout HEAD");

  const allowHistorical = process.env.FS_SAFE_ALLOW_LEGACY_GUEST === "true";
  if (allowHistorical && !lstatSync("posix", { throwIfNoEntry: false })) {
    console.log("::notice::Detached guest qualification is not applicable: this checkout has no standalone guest source. No candidate was uploaded.");
    return "not-applicable";
  }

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
    image, "sh", "-eu", "-s", "--", archiveSha256, elfSha256, target.cpu === "x64" ? "amd64" : "arm64",
    ...(allowHistorical ? historicalCapabilities : [])], {
    input: readFileSync(new URL("./test-detached-linux-guest.sh", import.meta.url)),
    stdio: ["pipe", "pipe", "inherit"], encoding: "utf8",
  });
  const outcome = checkDetachedGuestProof(result, elfSha256, allowHistorical);
  if (outcome === "not-applicable") {
    console.log("::notice::Detached guest qualification is not applicable: the installed guest advertises a historical operation set. No candidate was uploaded.");
    return outcome;
  }
  const receipt = {
    repository: process.env.GITHUB_REPOSITORY, run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT, job: process.env.GITHUB_JOB,
    source, target: target.rust, archive: basename(archive), archiveSha256,
    installedElfSha256: elfSha256,
  };
  writeFileSync(join(output, "candidate.json"), JSON.stringify(receipt, null, 2) + "\n");
  console.log("Detached guest passed all seven operations", receipt);
  return outcome;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const githubOutput = process.env.GITHUB_OUTPUT;
  assert(githubOutput, "expected the GitHub Actions output file");
  appendFileSync(githubOutput, `guest=${qualifyLinuxGuest()}\n`);
}
