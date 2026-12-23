import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configureFsSafeNative } from "../src/native-config.js";
import { __resetNativeLoaderForTest } from "../src/native.js";
import { root, type Root } from "../src/root.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const bundledNativeAvailable = Boolean(loadTestNative("optional"));

const { tempRoot } = useRealTempDirs();

afterEach(() => {
  __setFsSafeTestHooksForTest();
  configureFsSafeNative({ mode: "auto" });
  __resetNativeLoaderForTest();
});

async function fixture() {
  const base = await tempRoot("fs-safe-write-containment-");
  const rootDir = path.join(base, "root");
  const outside = path.join(base, "outside");
  const parent = path.join(rootDir, "data");
  const source = path.join(base, "source.txt");
  await fs.mkdir(parent, { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(source, "payload");

  let fallbackMutationReached = false;
  __setFsSafeTestHooksForTest({
    async beforeRootFallbackMutation(operation, targetPath) {
      if (operation !== "mkdir" || targetPath !== path.join(parent, "nested")) {
        return;
      }
      fallbackMutationReached = true;
      await fs.rename(parent, `${parent}-original`);
      await fs.symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
    },
  });

  const safeRoot = await root(rootDir);
  return { safeRoot, source, outside, parent, mutationReached: () => fallbackMutationReached };
}

type WriteOperation = {
  label: string;
  run(safeRoot: Root, source: string): Promise<void>;
};

const overwriteOperations: WriteOperation[] = [
  {
    label: "copyIn",
    run: async (safeRoot, source) => await safeRoot.copyIn("data/nested/value.txt", source),
  },
  {
    label: "write default overwrite",
    run: async (safeRoot) => await safeRoot.write("data/nested/value.txt", "payload"),
  },
  {
    label: "write explicit overwrite",
    run: async (safeRoot) =>
      await safeRoot.write("data/nested/value.txt", "payload", { overwrite: true }),
  },
];

describe.runIf(bundledNativeAvailable)("native overwrite containment", () => {
  it.each(overwriteOperations)(
    "keeps $label parent creation descriptor-relative in default mode",
    async ({ run }) => {
      const { safeRoot, source, outside, parent, mutationReached } = await fixture();
      await expect(run(safeRoot, source)).resolves.toBeUndefined();

      expect(mutationReached()).toBe(false);
      await expect(fs.readFile(path.join(parent, "nested/value.txt"), "utf8")).resolves.toBe(
        "payload",
      );
      await expect(fs.lstat(path.join(outside, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
});

it("preserves mode-off ancestry replaced during awaited parent preparation", async () => {
  configureFsSafeNative({ mode: "off" });
  const { safeRoot, source, outside, mutationReached } = await fixture();
  await expect(safeRoot.copyIn("data/nested/value.txt", source)).rejects.toBeTruthy();

  expect(mutationReached()).toBe(true);
  await expect(fs.lstat(path.join(outside, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.lstat(path.join(outside, "nested/value.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});
