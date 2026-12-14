import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyRootFileSync } from "../src/advanced.js";
import { sha256File } from "../src/durability.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __resetNativeLoaderForTest, __setNativeLoaderForTest } from "../src/native.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { useTempDirs } from "./helpers/vitest.js";

const native = loadTestNative("required-env");
const { tempRoot } = useTempDirs();
afterEach(() => {
  vi.restoreAllMocks();
  __resetFsSafeNativeConfigForTest();
  __resetNativeLoaderForTest();
});

describe.skipIf(!native)("zero range native dispatch", () => {
  it("keeps native hashing for absent and empty ranges", async () => {
    const source = path.join(await tempRoot("fs-safe-zero-native-"), "source");
    fs.writeFileSync(source, "abc");
    const hash = vi.fn(native!.sha256File!.bind(native));
    __setNativeLoaderForTest(() => ({ ...native!, sha256File: hash }));
    configureFsSafeNative({ mode: "require" });
    const expected = await sha256File(source);
    expect(await sha256File(source, { zeroRanges: [] })).toEqual(expected);
    expect(hash).toHaveBeenCalledTimes(2);
    expect(await sha256File(source, { zeroRanges: [{ offset: 0, length: 1 }] })).not.toEqual(expected);
    expect(hash).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === "win32")("keeps native copying for absent and empty ranges", async () => {
    const root = await tempRoot("fs-safe-zero-native-copy-");
    const source = path.join(root, "source");
    fs.writeFileSync(source, "abc");
    const copy = vi.fn(native!.copyFileExclusiveSync!.bind(native));
    __setNativeLoaderForTest(() => ({ ...native!, copyFileExclusiveSync: copy }));
    configureFsSafeNative({ mode: "require" });
    for (const [index, zeroRanges] of [undefined, [], [{ offset: 0, length: 1 }]].entries()) {
      using copied = copyRootFileSync({
        source: { rootPath: root, absolutePath: source },
        destination: { rootPath: root, absolutePath: path.join(root, `copy-${index}`) },
        zeroRanges,
      });
      expect(fs.readFileSync(copied.path, "utf8")).toBe(index === 2 ? "\0bc" : "abc");
    }
    expect(copy).toHaveBeenCalledTimes(2);
  });
});
