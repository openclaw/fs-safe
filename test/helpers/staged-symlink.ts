import fs from "node:fs";
import path from "node:path";
import { afterEach, vi } from "vitest";
import { configureFsSafeNative } from "../../src/native-config.js";
import { __loadBundledNativeForTest, __resetNativeLoaderForTest, type NativeBinding } from "../../src/native.js";
import { useRealTempDirs } from "./vitest.js";

export function useStagedSymlink() {
  const supported = process.platform === "linux" || process.platform === "darwin";
  let binding: NativeBinding | undefined;
  try { binding = __loadBundledNativeForTest(); } catch {
    if (supported && process.env.FS_SAFE_NATIVE_MODE === "require") throw new Error("native binding required");
  }
  const { tempRoot } = useRealTempDirs();
  afterEach(() => {
    vi.restoreAllMocks();
    configureFsSafeNative({ mode: "auto" });
    __resetNativeLoaderForTest();
  });

  async function stagedDirectory() {
    const directory = await tempRoot("fs-safe-symlink-");
    fs.mkdirSync(path.join(directory, "runtime"));
    fs.writeFileSync(path.join(directory, "runtime", "sentinel"), "untouched");
    fs.symlinkSync("runtime", path.join(directory, "stage"));
    return directory;
  }
  return { binding, supported, tempRoot, stagedDirectory };
}

export function identity(directory: string, name: string) {
  const { dev, ino } = fs.lstatSync(path.join(directory, name), { bigint: true });
  return { dev, ino };
}
