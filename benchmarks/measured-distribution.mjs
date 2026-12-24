import assert from "node:assert/strict";

const SHA1 = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const BUILD_ID = /^[a-z][a-z0-9-]{0,63}$/u;
export const SAMPLE_SEMANTICS = "Each samplesUs value is an average microseconds per call over result.iterations.";
const ARGUMENT_FIELDS = Object.freeze([
  ["measured-build-id", "buildId"],
  ["measured-source-role", "sourceRole"],
  ["measured-source-commit", "sourceCommit"],
  ["measured-source-tree", "sourceTree"],
  ["filename-source-blob", "filenameSourceBlob"],
  ["filename-source-hash", "filenameSourceHash"],
  ["expected-filename-fallback-profile", "expectedFilenameFallbackProfile"],
]);

export const MEASURED_SOURCE_ARGUMENT_NAMES = ARGUMENT_FIELDS.map(([option]) => option);

export function measuredDistributionMetadata(args, sanitize, distHash) {
  const fallback = "../nested/fallback?.json";
  const result = sanitize("<>", fallback);
  assert(result === fallback || result === "fallback.json", "Unexpected filename fallback");
  const observedFilenameFallbackProfile = result === fallback ? "legacy" : "sanitized";
  const present = ARGUMENT_FIELDS.filter(([option]) => args[option] !== undefined);
  if (!present.length) {
    return { binding: "standalone", distHash, observedFilenameFallbackProfile, expectedFilenameFallbackProfile: null };
  }
  assert.equal(present.length, ARGUMENT_FIELDS.length, "measured source arguments must be supplied together");
  const binding = Object.fromEntries(ARGUMENT_FIELDS.map(([option, property]) => [property, args[option]]));
  assert.match(binding.buildId, BUILD_ID, "invalid measured build ID");
  assert(["candidate", "baseline"].includes(binding.sourceRole), "invalid measured source role");
  assert.match(binding.sourceCommit, SHA1, "invalid measured source commit");
  assert.match(binding.sourceTree, SHA1, "invalid measured source tree");
  assert.match(binding.filenameSourceBlob, SHA1, "invalid filename source blob");
  assert.match(binding.filenameSourceHash, SHA256, "invalid filename source hash");
  assert.equal(binding.expectedFilenameFallbackProfile, observedFilenameFallbackProfile,
    "Observed filename fallback profile does not match the planned source profile");
  return { binding: "method-audit-plan-v1", ...binding, distHash, observedFilenameFallbackProfile };
}
