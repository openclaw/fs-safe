import fsSync, { type BigIntStats } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../../src/native-config.js";
import { __loadBundledNativeForTest, __resetNativeLoaderForTest } from "../../src/native.js";
import { tempWorkspace, tempWorkspaceSync, type TempWorkspaceOptions } from "../../src/temp.js";
import * as cleanup from "../../src/temp-cleanup.js";
import { useRealTempDirs } from "./vitest.js";

export function observeSyncOpen(observe: (args: Parameters<typeof fsSync.openSync>, fd: number) => void) {
  const open = fsSync.openSync.bind(fsSync);
  return vi.spyOn(fsSync, "openSync").mockImplementation((...args) => {
    const fd = open(...args);
    observe(args, fd);
    return fd;
  });
}

export function withUmask<T>(mode: number, run: () => T): T {
  const previous = process.umask(mode);
  try {
    return run();
  } finally {
    process.umask(previous);
  }
}

export function tempWorkspaceSyncWithUmask022(options: Parameters<typeof tempWorkspaceSync>[0]) {
  return withUmask(0o022, () => tempWorkspaceSync(options));
}

export function workspaceCreators(variant: "sync" | "async") {
  async function create(rootDir: string, options: Partial<TempWorkspaceOptions> = {}) {
    const params = { rootDir, prefix: "workspace-", ...options };
    return variant === "async" ? await tempWorkspace(params) : tempWorkspaceSync(params);
  }

  async function createWithModeCorrection(rootDir: string) {
    if (variant === "sync" && (process.platform === "linux" || process.platform === "darwin")) {
      return withUmask(0o077, () => tempWorkspaceSync({ rootDir, prefix: "workspace-", dirMode: 0o750 }));
    }
    return await create(rootDir, { dirMode: 0o750 });
  }

  return { create, createWithModeCorrection };
}

export function useWorkspaceFixture() {
  beforeEach(() => configureFsSafeNative({ mode: "off" }));
  return useCleanupFixture();
}

export function useCleanupFixture() {
  const fixture = useRealTempDirs();
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup.__cleanupRegisteredTempPathsForTest();
    __resetNativeLoaderForTest();
    __resetFsSafeNativeConfigForTest();
  });
  return fixture;
}

export function isWorkspaceChild(rootDir: string, name: unknown): name is string {
  return typeof name === "string" && path.dirname(name) === rootDir &&
    path.basename(name).startsWith("workspace-");
}

export function observeFirstChild(rootDir: string, inspect: (dir: string, stat: BigIntStats) => void) {
  const lstat = fsSync.lstatSync.bind(fsSync);
  let observed = false;
  vi.spyOn(fsSync, "lstatSync").mockImplementation((name, options) => {
    const stat = lstat(name, options);
    if (!observed && isWorkspaceChild(rootDir, name) && typeof stat?.ino === "bigint") {
      observed = true;
      inspect(name, stat as BigIntStats);
    }
    return stat;
  });
}

type SafeIdentity = Readonly<{ dev: number; ino: number }>;

export function projectSafeIdentity(
  stat: { dev: number | bigint; ino: number | bigint },
  identity: SafeIdentity,
): void {
  stat.dev = typeof stat.dev === "bigint" ? BigInt(identity.dev) : identity.dev;
  stat.ino = typeof stat.ino === "bigint" ? BigInt(identity.ino) : identity.ino;
}

export function bundledCleanupBinding() {
  try {
    return __loadBundledNativeForTest();
  } catch {
    return undefined;
  }
}
