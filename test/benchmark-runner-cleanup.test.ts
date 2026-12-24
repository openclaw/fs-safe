import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  finalizeBenchmarkRun,
  finishBenchmarkInvocation,
} from "../benchmarks/runner-cleanup.mjs";

describe("benchmark runner cleanup", () => {
  it("preserves the primary failure alongside invocation and cleanup failures", async () => {
    const acquisitionFailure = new Error("acquisition failed");
    const afterFailure = new Error("after failed");
    let caught: unknown;
    try {
      await finishBenchmarkInvocation(
        [acquisitionFailure],
        async () => { throw afterFailure; },
        "invocation failed",
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([acquisitionFailure, afterFailure]);

    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-benchmark-primary-"));
    try {
      await expect(finalizeBenchmarkRun({
        initialFailures: [acquisitionFailure],
        workspace,
      })).rejects.toBe(acquisitionFailure);
      expect(fs.existsSync(workspace)).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
