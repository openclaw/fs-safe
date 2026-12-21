import fsSync from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { metadataPromiseOverhead } from "../scripts/native-call-budget-resources.mjs";
import { configureFsSafeNative } from "../src/config.js";
import { createDirectorySync } from "../src/create.js";
import { root } from "../src/root.js";
import { countAsyncResources } from "./helpers/fs-call-budget.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

it("bounds mkdir metadata promises without adding filesystem hops", async () => {
  const directory = await tempRoot("fs-safe-mkdir-budget-");
  configureFsSafeNative({ mode: "off" });
  try {
    const safe = await root(directory);
    // Existing traversal adds 16 promises (ensureRoot: 7); the unchanged root
    // observation now schedules one lstat request and eleven additional promises.
    const posix = process.platform !== "win32";
    const child = path.join(directory, "child");
    const sync = path.join(directory, "sync");
    const cases = [
      ["mkdir", 21 + (posix ? 27 : 0), posix ? 3 : 0, () => safe.mkdir("child"), () => fsSync.rmdirSync(child)],
      ["mkdir-recursive", 21 + (posix ? 27 : 0), posix ? 3 : 0, () => safe.mkdir("a/b/c"),
        () => fsSync.rmSync(path.join(directory, "a"), { recursive: true })],
      ["ensureRoot", 21 + (posix ? 18 : 0), posix ? 2 : 0, () => safe.ensureRoot(), () => {}],
      ["mkdir-sync", 2, 0, () => createDirectorySync(sync), () => fsSync.rmdirSync(sync)],
    ] as const;
    for (const [name, limit, metadata, operation, cleanup] of cases) {
      await operation();
      cleanup();
      const { promises, asyncFs } = await countAsyncResources(operation);
      cleanup();
      expect(promises, name).toBeLessThanOrEqual(limit + metadataPromiseOverhead(metadata));
      expect(asyncFs, name).toBe(metadata);
    }
  } finally {
    configureFsSafeNative({ mode: "auto" });
  }
});
