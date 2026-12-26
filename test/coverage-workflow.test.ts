import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(new URL("../.github/workflows/coverage.yml", import.meta.url), "utf8")
  .replace(/\r\n?/gu, "\n");
const jobs = Object.fromEntries([...workflow.matchAll(
  /^  ([a-z][a-z_-]*):\n((?: {4,}[^\n]*\n|\n)*)/gmu,
)].map((match) => [match[1]!, match[2]!]));

function admitted(name: string, event: string, covered?: string, result = "success", cancelled = false) {
  const condition = jobs[name]!.match(/^    if: (.+)$/mu)?.[1];
  expect(condition).toBeDefined();
  return runInNewContext(condition!.replace(/^\$\{\{\s*|\s*\}\}$/gu, ""), {
    github: { event_name: event },
    needs: { recent_push: { outputs: { covered } }, coverage: { result } },
    cancelled: () => cancelled,
  }, { timeout: 100 });
}

describe("scheduled coverage", () => {
  it("only consults previous push runs on the daily schedule", () => {
    expect(admitted("recent_push", "schedule")).toBe(true);
    for (const event of ["pull_request", "push", "workflow_dispatch"]) {
      expect(admitted("recent_push", event)).toBe(false);
      for (const job of ["coverage", "rust-coverage", "report"]) {
        expect(admitted(job, event), job).toBe(true);
      }
    }
  });

  it("runs both collectors unless the lookup positively confirms coverage", () => {
    for (const job of ["coverage", "rust-coverage"]) {
      expect(jobs[job]).toContain("needs: recent_push");
      expect(admitted(job, "schedule", "true")).toBe(false);
      expect(admitted(job, "schedule", "")).toBe(true);
      expect(admitted(job, "schedule", undefined, "success", true)).toBe(false);
    }
  });

  it("merges only a completed coverage matrix, even when the lookup was skipped", () => {
    expect(jobs.report).toContain("needs: coverage");
    expect(admitted("report", "schedule")).toBe(true);
    for (const result of ["skipped", "cancelled", "failure"]) {
      expect(admitted("report", "schedule", undefined, result)).toBe(false);
    }
  });
});
