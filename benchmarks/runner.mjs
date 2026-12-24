import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadBuild, measure } from "./core.mjs";
import { workloads } from "./lifecycle.mjs";
import { compareNodeBaselineCases } from "./node-baseline-cases.mjs";
import { median } from "./node-baseline-report.mjs";
import { finalizeBenchmarkRun } from "./runner-cleanup.mjs";

const sourceFields = {
  "measured-build-id": "buildId",
  "measured-source-role": "sourceRole",
  "measured-source-commit": "sourceCommit",
  "measured-source-tree": "sourceTree",
  "filename-source-blob": "filenameSourceBlob",
  "filename-source-hash": "filenameSourceHash",
  "expected-filename-fallback-profile": "expectedFilenameFallbackProfile",
};

const args = {
  iterations: 100, samples: 5, warmup: 5, mode: "off", filter: "",
  "copy-shape": "mixed", "copy-files": 64, "copy-file-bytes": 4096,
};
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i].replace(/^--/, "");
  if (key === "") continue;
  const allowed = [
    "iterations", "samples", "warmup", "mode", "json", "filter", "dist", "compare-dist",
    "copy-shape", "copy-files", "copy-file-bytes", "copy-concurrency",
    ...Object.keys(sourceFields),
  ];
  if (!allowed.includes(key)) throw new Error(`Unknown argument: ${key}`);
  const value = process.argv[++i];
  if (value === undefined || value.startsWith("--") || (!value && key !== "filter")) throw new Error(`Missing value for ${key}`);
  args[key] = ["iterations", "samples", "warmup", "copy-files", "copy-file-bytes"].includes(key) ? Number(value) : value;
}
for (const key of ["iterations", "samples", "warmup"]) {
  assert(Number.isSafeInteger(args[key]) && args[key] >= (key === "warmup" ? 0 : 1), `Invalid ${key}`);
}
assert(["off", "require", "auto"].includes(args.mode), "Invalid native mode");
assert(["empty", "flat", "nested", "mixed"].includes(args["copy-shape"]), "Invalid copy shape");
assert(Number.isSafeInteger(args["copy-files"]) && args["copy-files"] >= 0 && args["copy-files"] <= 100_000, "Invalid copy file count");
assert(Number.isSafeInteger(args["copy-file-bytes"]) && args["copy-file-bytes"] >= 0 && args["copy-file-bytes"] <= 1024 * 1024, "Invalid copy file size");
assert(args["copy-files"] * args["copy-file-bytes"] <= 512 * 1024 * 1024, "Copy fixture exceeds 512 MiB");
if (args["copy-concurrency"] !== undefined) {
  args["copy-concurrency"] = args["copy-concurrency"].split(",").map(Number);
  assert(args["copy-concurrency"].length > 0 && args["copy-concurrency"].every(value => Number.isInteger(value) && value >= 1 && value <= 32), "Invalid copy concurrency");
  assert(new Set(args["copy-concurrency"]).size === args["copy-concurrency"].length, "Duplicate copy concurrency");
}
const packageRoot = path.resolve(import.meta.dirname, "..");
const dist = path.resolve(args.dist ?? path.join(packageRoot, "dist"));
const modules = ["index", "advanced", "file-lock", "archive", "copy"];
const build = await loadBuild(dist, args.mode, modules);
const baseline = args["compare-dist"] && await loadBuild(path.resolve(args["compare-dist"]), args.mode, modules);
if (baseline) assert.equal(build.nativeLoaded, baseline.nativeLoaded, "Native modes differ between builds");
let measuredDistribution;
if (Object.keys(sourceFields).some(key => args[key] !== undefined)) {
  const source = Object.fromEntries(Object.entries(sourceFields).map(([flag, field]) => [field, args[flag]]));
  assert.match(source.buildId, /^[a-z][a-z0-9-]{0,63}$/u);
  assert(["candidate", "baseline"].includes(source.sourceRole));
  for (const id of [source.sourceCommit, source.sourceTree, source.filenameSourceBlob]) assert.match(id, /^[0-9a-f]{40}$/u);
  assert.match(source.filenameSourceHash, /^[0-9a-f]{64}$/u);
  const fallback = "../nested/fallback?.json";
  const output = build.api.sanitizeUntrustedFileName("<>", fallback);
  assert(output === fallback || output === "fallback.json", "Unexpected filename fallback");
  const observedFilenameFallbackProfile = output === fallback ? "legacy" : "sanitized";
  assert.equal(source.expectedFilenameFallbackProfile, observedFilenameFallbackProfile,
    "Observed filename fallback profile does not match the planned source profile");
  measuredDistribution = { binding: "method-audit-plan-v1", ...source, distHash: build.distSha256, observedFilenameFallbackProfile };
}
const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-methods-")));
const failures = [];
const results = [];

function summary(values) {
  const samplesUs = values.map(ns => ns / 1000);
  return {
    samplesUs, medianUs: median(samplesUs),
    minUs: Math.min(...samplesUs), maxUs: Math.max(...samplesUs),
  };
}

async function prepare(api, name) {
  const directory = path.join(workspace, name);
  fs.mkdirSync(directory);
  return workloads(api, directory, args);
}

try {
  const candidate = await prepare(build.api, "candidate");
  const rows = baseline
    ? compareNodeBaselineCases(candidate, await prepare(baseline.api, "baseline"))
    : candidate;
  assert(rows.length, "Filter selected no runnable workloads");
  for (const row of rows) {
    const { samples, iterations } = await measure(row, args, baseline ? ["raw", "safe"] : ["safe"]);
    const result = { name: row.operation, iterations, ...summary(samples.safe) };
    if (baseline) {
      result.baseline = summary(samples.raw);
      result.ratio = result.medianUs / result.baseline.medianUs;
    }
    results.push(result);
    const ratio = baseline ? ` (candidate/baseline ${result.ratio.toFixed(3)}x)` : "";
    console.error(`${result.name}: ${result.medianUs.toFixed(2)} us/call${ratio}`);
  }
} catch (error) {
  failures.push(error);
}
await finalizeBenchmarkRun({ initialFailures: failures, workspace });

if (args.json) {
  const report = {
    schemaVersion: 1,
    copyFixture: {
      shape: args["copy-shape"],
      files: args["copy-shape"] === "empty" ? 0 : args["copy-files"],
      bytesPerFile: args["copy-file-bytes"],
      extraPayloadBytes: args["copy-shape"] === "mixed" ? 1024 * 1024 : 0,
      concurrency: args["copy-concurrency"] ?? null,
    },
    metadata: {
      node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model,
      mode: args.mode, native: build.nativeLoaded, nativeHash: build.nativeSha256,
      distHash: build.distSha256, measuredDistribution,
      comparison: baseline ? { distHash: baseline.distSha256, nativeHash: baseline.nativeSha256 } : null,
      samples: args.samples, date: new Date().toISOString(),
      sampleSemantics: "Each sample is the mean microseconds per call over result.iterations.",
    },
    results,
  };
  fs.writeFileSync(args.json, JSON.stringify(report, null, 2) + "\n");
}
console.log(`Measured ${results.length} cases. Native ${args.mode}: ${build.nativeLoaded ? "loaded" : "off/unavailable"}.`);
