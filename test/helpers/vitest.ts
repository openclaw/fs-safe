import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, it, vi } from "vitest";

export const itPosix = it.runIf(process.platform !== "win32");
export const itWin32 = it.runIf(process.platform === "win32");
export const itDarwin = it.runIf(process.platform === "darwin");

// Hosted Windows runners stall ordinary filesystem calls for seconds. Across 108
// CI jobs, the slowest run of any sub-second test was 7.1 s. Call at file scope
// in real-I/O suites whose tests are fast; other platforms keep the 5 s default.
export function allowWindowsFilesystemStalls(): void {
  if (process.platform === "win32") vi.setConfig({ testTimeout: 15_000 });
}

export async function trackedTempDir(prefix: string, tempDirs: string[]): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

export function createTempDirs(realpath = false) {
  const tempDirs: string[] = [];
  return {
    tempDirs,
    async tempRoot(prefix: string): Promise<string> {
      const directory = await trackedTempDir(prefix, tempDirs);
      return realpath ? await fs.realpath(directory) : directory;
    },
    async cleanup() {
      await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { force: true, recursive: true })));
    },
  };
}

function useTempDirsFixture(realpath: boolean) {
  const { cleanup, ...fixture } = createTempDirs(realpath);
  // Vitest runs later afterEach hooks first, restoring local mocks before cleanup.
  afterEach(cleanup);
  return fixture;
}

export function useTempDirs() {
  return useTempDirsFixture(false);
}

export function useRealTempDirs() {
  return useTempDirsFixture(true);
}
