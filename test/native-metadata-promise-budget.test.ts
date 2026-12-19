import { AsyncResource, createHook } from "node:async_hooks";
import { lstat, open, stat } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { metadataPromiseOverhead } from "../scripts/native-call-budget-resources.mjs";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

async function countPromises(call: () => Promise<unknown>, missing = false) {
  const owner = new AsyncResource("fs-safe-test-metadata");
  const descendants = new Set([owner.asyncId()]);
  let count = 0;
  const hook = createHook({ init(id, type, trigger) {
    if (!descendants.has(trigger)) return;
    descendants.add(id);
    if (type === "PROMISE") count++;
  } });
  let error: unknown;
  try {
    hook.enable();
    await owner.runInAsyncScope(call);
  } catch (cause) {
    error = cause;
  } finally {
    hook.disable();
    owner.emitDestroy();
  }
  if (missing) expect(error).toMatchObject({ code: "ENOENT" });
  else if (error !== undefined) throw error;
  return count;
}

it("accounts only for the runtime's promises on known metadata calls", async () => {
  if (process.versions.bun) {
    const [major, minor, patch] = process.versions.node.split(".").map(Number);
    const hasOverhead = major > 26 || (major === 26 && (minor < 15 || (minor === 15 && patch === 0)));
    expect(metadataPromiseOverhead(22)).toBe(hasOverhead ? 44 : 0);
    return;
  }
  const directory = await tempRoot("fs-safe-metadata-budget-");
  const present = path.join(directory, "file");
  const absent = path.join(directory, "absent");
  const handle = await open(present, "wx");
  try {
    const pathBudget = 5 + metadataPromiseOverhead(1);
    for (const bigint of [false, true]) {
      for (const metadata of [stat, lstat]) {
        expect(await countPromises(() => metadata(present, { bigint }))).toBe(pathBudget);
        expect(await countPromises(() => metadata(absent, { bigint }), true)).toBe(pathBudget + 2);
      }
      expect(await countPromises(() => handle.stat({ bigint }))).toBe(pathBudget + 2);
    }
    expect(await countPromises(() => stat(present).then(stats => stats.size))).toBe(pathBudget + 1);
  } finally {
    await handle.close();
  }
});
