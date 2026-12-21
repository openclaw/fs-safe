import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { configureFsSafeNative } from "../src/config.js";
import { root } from "../src/root.js";
import { countAsyncResources } from "./helpers/fs-call-budget.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

// Four promises per additional entry belong to the public async-generator protocol.
// Snapshot consumption must not add another promise pair or delegation layer.
it("bounds flat-walk promises without adding filesystem observations", async () => {
  configureFsSafeNative({ mode: "off" });
  try {
    const directory = await tempRoot("fs-safe-walk-promises-");
    const capability = await root(directory);
    const counts = [];
    for (const width of [64, 128]) {
      for (let index = 0; index < width; index++) {
        fsSync.writeFileSync(path.join(directory, `${index}`), "");
      }
      let entries = 0;
      using lstat = vi.spyOn(fsSync, "lstatSync");
      using readdir = vi.spyOn(fs, "readdir");
      const resources = await countAsyncResources(async () => {
        for await (const _entry of capability.walk("", { symlinkPolicy: "skip" })) entries++;
      });
      counts.push({ ...resources, entries, lstat: lstat.mock.calls.length, readdir: readdir.mock.calls.length });
    }
    expect(counts[1]!.entries - counts[0]!.entries).toBe(64);
    // Leave room for test-runner bookkeeping, but not another per-entry pair.
    expect(counts[1]!.promises - counts[0]!.promises).toBeLessThanOrEqual(4 * 64 + 16);
    expect(counts[1]!.lstat - counts[0]!.lstat).toBe(64);
    expect(counts.map(count => count.readdir)).toEqual([1, 1]);
    expect(counts[1]!.asyncFs).toBe(counts[0]!.asyncFs);
  } finally { configureFsSafeNative({ mode: "auto" }); }
});
