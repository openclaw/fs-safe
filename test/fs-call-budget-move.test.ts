import fsSync from "node:fs";
import path from "node:path";
import { AsyncResource, createHook } from "node:async_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { metadataPromiseOverhead } from "../scripts/native-call-budget-resources.mjs";
import { configureFsSafeNative } from "../src/config.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { root } from "../src/root.js";
import { observeFsCalls } from "./helpers/fs-call-budget.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

// Move owns no FileHandles: the fallback dispatches rename, while native move
// owns and closes synchronous descriptors inside its admission helpers.
const moveNativeAvailable = typeof loadTestNative("optional")?.renameReplaceWithIdentity === "function";
describe("move filesystem call budgets", () => {
  afterEach(() => configureFsSafeNative({ mode: "auto" }));
  for (const mode of ["off", "auto", "require"] as const) {
    it.skipIf(mode !== "off" && !moveNativeAvailable)(`pins move observations in ${mode} mode`, async () => {
      configureFsSafeNative({ mode });
      const directory = await tempRoot("fs-safe-move-budget-");
      const scoped = await root(directory);
      const source = path.join(directory, "source");
      const target = path.join(directory, "target");
      for (const overwrite of mode === "off" ? [true] : [true, false]) {
        const prepare = () => {
          fsSync.writeFileSync(source, "source");
          if (overwrite) fsSync.writeFileSync(target, "target");
          else fsSync.rmSync(target, { force: true });
        };
        prepare();
        await scoped.move("source", "target", { overwrite });
        prepare();
        using calls = observeFsCalls();
        const { counts } = calls;
        let promises = 0;
        // Exclude runner work that happens while the asynchronous rename is pending.
        const operation = new AsyncResource("fs-safe-move-budget");
        const descendants = new Set([operation.asyncId()]);
        const hook = createHook({ init(id, type, trigger) {
          if (!descendants.has(trigger)) return;
          descendants.add(id);
          if (type === "PROMISE") promises++;
        } });
        try {
          calls.start();
          hook.enable();
          await Promise.resolve();
          expect(promises).toBe(0);
          await operation.runInAsyncScope(() => scoped.move("source", "target", { overwrite }));
        } finally {
          hook.disable();
          operation.emitDestroy();
          calls.stop();
        }
        const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
        const asyncTotal = [...counts].reduce((sum, [name, count]) => sum + (name.startsWith("p.") ? count : 0), 0);
        const breakdown = JSON.stringify(Object.fromEntries(counts));
        // Traversal and six existing root fences offload 15 lstat, 7 stat and
        // 1 realpath calls; aggregate syscall and canonicalization totals stay fixed.
        // Missing targets also schedule rejected metadata probes (+16 promises).
        const posix = process.platform !== "win32";
        expect(["p.lstat", "p.stat", "p.realpath"].map(name => counts.get(name) ?? 0), breakdown).toEqual(posix ? [15, 7, 1] : [0, 0, 0]);
        const traversalPromises = posix ? (overwrite ? 101 : 117) + 6 * 11 : 0;
        expect(promises, breakdown).toBe((overwrite && mode !== "require" ? 82 : 73) + traversalPromises + metadataPromiseOverhead(posix ? 22 : 0));
        if (process.platform !== "win32") {
          const callBudget = overwrite ? mode === "require" ? 36 : 33 : mode === "auto" && process.platform === "linux" ? 35 : 34;
          expect(total, breakdown).toBe(callBudget);
          expect((counts.get("s.realpathSync.native") ?? 0) + (counts.get("p.realpath") ?? 0), breakdown).toBe(overwrite && mode !== "require" ? 4 : 3);
        }
        expect(asyncTotal).toBe((posix ? 23 : 0) + (mode === "require" || !overwrite ? 0 : 1));
        expect(fsSync.readFileSync(target, "utf8")).toBe("source");
        expect(fsSync.existsSync(source)).toBe(false);
      }
    });
  }
});
