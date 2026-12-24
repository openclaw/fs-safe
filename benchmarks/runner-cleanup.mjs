import fs from "node:fs";

export async function finishBenchmarkInvocation(failures, after, message) {
  try {
    await after();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, message);
}

export function finalizeBenchmarkRun({ initialFailures, workspace }) {
  return finishBenchmarkInvocation(initialFailures,
    () => fs.rmSync(workspace, { recursive: true, force: true }),
    "benchmark execution or cleanup failed");
}
