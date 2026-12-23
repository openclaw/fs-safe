import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replaceFileAtomic, replaceFileAtomicSync } from "../src/atomic.js";
import { fileStoreSync } from "../src/store.js";
import {
  __cleanupRegisteredTempPathsForTest,
} from "../src/temp-cleanup.js";
import {
  FAILURE_VALUES, captureAsync, captureSync, consumeRetainedRegistration,
  thrownValue, expectCleanupWrapper, expectAggregate, type Captured,
} from "./helpers/atomic-settlement.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

const PUBLIC_FAILURE_SCENARIOS = ["cleanup-reported", "cleanup-suppressed", "close"] as const;

afterEach(() => {
  vi.restoreAllMocks();
  __cleanupRegisteredTempPathsForTest();
});

function failPublishedClose(failure: unknown) {
  const open = fsSync.openSync.bind(fsSync);
  const close = fsSync.closeSync.bind(fsSync);
  const owned = new Set<number>();
  const failed = vi.fn();
  const openSync: typeof fsSync.openSync = (candidate, flags, mode) => {
    const fd = open(candidate, flags, mode);
    if (path.basename(String(candidate)).startsWith(".fs-safe-")) owned.add(fd);
    return fd;
  };
  function closeSync(fd: number) {
    const temp = owned.delete(fd);
    close(fd);
    if (temp) {
      failed();
      throw failure;
    }
  }
  return { openSync, closeSync, failed };
}

function spyOnStoreClose(failure: unknown) {
  const { openSync, closeSync, failed } = failPublishedClose(failure);
  vi.spyOn(fsSync, "openSync").mockImplementation(openSync);
  vi.spyOn(fsSync, "closeSync").mockImplementation(closeSync);
  return failed;
}

describe("public atomic settlement boundary", () => {
  describe.each(["async", "sync"] as const)("%s", (mode) => {
    it.each(FAILURE_VALUES.flatMap((failure) =>
      PUBLIC_FAILURE_SCENARIOS.map((scenario) => ({ failure, scenario }))))(
      "preserves $failure.label through $scenario",
      async ({ failure, scenario }) => {
        const root = await tempRoot(`fs-safe-public-atomic-settlement-${mode}-${scenario}-`);
        const filePath = path.join(root, "target");
        await fs.writeFile(filePath, "old");
        const cleanupFailure = new Error("cleanup failure");
        const closeFailure = new Error("close failure");
        let tempPath = "";
        const cleanup = vi.fn(() => {
          if (scenario !== "close") throw cleanupFailure;
        });
        const closeAttempt = vi.fn();
        const options = {
          filePath, content: "new", throwOnCleanupError: scenario === "cleanup-reported",
        };
        function beforeRename({ tempPath: candidate }: { tempPath: string }): never {
          tempPath = candidate;
          throw failure.value;
        }
        let outcome: Captured;
        if (mode === "async") {
          const open: typeof fs.open = async (candidate, flags, mode) => {
            const handle = await fs.open(candidate, flags, mode);
            if (typeof candidate === "string" && candidate.includes(".fs-safe-replace.")) {
              const close = handle.close.bind(handle);
              handle.close = async () => {
                closeAttempt();
                await close();
                if (scenario === "close") throw closeFailure;
              };
            }
            return handle;
          };
          const unlink: typeof fs.unlink = async (candidate) => {
            if (candidate === tempPath) cleanup();
            await fs.unlink(candidate);
          };

          outcome = await captureAsync(() => replaceFileAtomic({
            ...options, fileSystem: { promises: { ...fs, open, unlink } },
            beforeRename: async state => beforeRename(state),
          }));
        } else {
          let tempFd: number | undefined;
          outcome = captureSync(() => replaceFileAtomicSync({
            ...options, beforeRename,
            fileSystem: {
              ...fsSync,
              openSync(candidate, flags, mode) {
                const fd = fsSync.openSync(candidate, flags, mode);
                if (typeof candidate === "string" && candidate.includes(".fs-safe-replace.")) tempFd = fd;
                return fd;
              },
              unlinkSync(candidate) {
                if (candidate === tempPath) cleanup();
                fsSync.unlinkSync(candidate);
              },
              closeSync(fd) {
                if (fd === tempFd) closeAttempt();
                fsSync.closeSync(fd);
                if (fd === tempFd && scenario === "close") throw closeFailure;
              },
            },
          }));
        }

        const actual = thrownValue(outcome);
        if (scenario === "cleanup-reported") expectCleanupWrapper(actual, failure.value, cleanupFailure);
        else if (scenario === "cleanup-suppressed") expect(actual).toBe(failure.value);
        else expectAggregate(actual, "Atomic file replace and close failed",
          first => expect(first).toBe(failure.value), closeFailure);
        expect(cleanup).toHaveBeenCalledOnce();
        expect(closeAttempt).toHaveBeenCalledOnce();
        await expect(fs.readFile(filePath, "utf8")).resolves.toBe("old");
        if (scenario !== "close") {
          await expect(fs.readFile(tempPath, "utf8")).resolves.toBe("new");
          consumeRetainedRegistration(tempPath);
        }
        await expect(fs.lstat(tempPath)).rejects.toMatchObject({ code: "ENOENT" });
      },
    );
  });

  it("keeps a synchronous store's thrown undefined distinct from a close failure", async () => {
    const root = await tempRoot("fs-safe-store-settlement-undefined-close-");
    const filePath = path.join(root, "target");
    fsSync.writeFileSync(filePath, "old");
    const store = fileStoreSync({ rootDir: root, durable: false });
    const openSync = fsSync.openSync.bind(fsSync);
    const renameSync = fsSync.renameSync.bind(fsSync);
    const closeSync = fsSync.closeSync.bind(fsSync);
    const closeFailure = new Error("store temp close failure");
    let tempPath = "";
    let tempFd: number | undefined;
    let closeAttempts = 0;

    vi.spyOn(fsSync, "openSync").mockImplementation(((candidate, flags, mode) => {
      const fd = openSync(candidate, flags, mode);
      if (typeof candidate === "string" && candidate.includes(".fs-safe-")) {
        tempPath = candidate;
        tempFd = fd;
      }
      return fd;
    }) as typeof fsSync.openSync);
    vi.spyOn(fsSync, "renameSync").mockImplementation(((source, destination) => {
      if (source === tempPath) throw undefined;
      renameSync(source, destination);
    }) as typeof fsSync.renameSync);
    vi.spyOn(fsSync, "closeSync").mockImplementation(((fd) => {
      if (fd === tempFd) {
        closeAttempts += 1;
        closeSync(fd);
        throw closeFailure;
      }
      closeSync(fd);
    }) as typeof fsSync.closeSync);

    const outcome = captureSync(() => store.write("target", "new", { durable: false }));
    expectAggregate(
      thrownValue(outcome),
      "Atomic file replace and close failed",
      (first) => expect(Object.is(first, undefined)).toBe(true),
      closeFailure,
    );
    expect(closeAttempts).toBe(1);
    expect(fsSync.readFileSync(filePath, "utf8")).toBe("old");
    expect(() => fsSync.lstatSync(tempPath)).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });
});

describe("public post-publication settlement", () => {
  it.each(FAILURE_VALUES.flatMap((failure) =>
    ["async", "sync", "store"].map((api) => ({ failure, api }))))(
    "preserves $api successful-publication close throwing $failure.label",
    async ({ failure, api }) => {
      const root = await tempRoot(`fs-safe-published-settlement-${api}-`);
      const filePath = path.join(root, "target");
      await fs.writeFile(filePath, "old");
      let outcome: Captured;
      let closed: ReturnType<typeof spyOnStoreClose>;
      if (api === "async") {
        closed = vi.fn();
        const open: typeof fs.open = async (candidate, flags, mode) => {
          const handle = await fs.open(candidate, flags, mode);
          if (path.basename(String(candidate)).startsWith(".fs-safe-")) {
            const close = handle.close.bind(handle);
            handle.close = async () => {
              closed();
              await close();
              throw failure.value;
            };
          }
          return handle;
        };
        outcome = await captureAsync(() => replaceFileAtomic({
          filePath,
          content: "published",
          fileSystem: { promises: { ...fs, open } },
        }));
      } else if (api === "store") {
        closed = spyOnStoreClose(failure.value);
        const store = fileStoreSync({ rootDir: root, durable: false });
        outcome = captureSync(() => store.write("target", "published"));
      } else {
        const { openSync, closeSync, failed } = failPublishedClose(failure.value);
        closed = failed;
        outcome = captureSync(() => replaceFileAtomicSync({
          filePath, content: "published", fileSystem: { ...fsSync, openSync, closeSync },
        }));
      }
      expect(thrownValue(outcome)).toBe(failure.value);
      expect(closed).toHaveBeenCalledOnce();
      await expect(fs.readFile(filePath, "utf8")).resolves.toBe("published");
      expect(await fs.readdir(root)).toEqual(["target"]);
    },
  );

  it("retains store publication when rename commits then throws undefined and close throws false", async () => {
    const root = await tempRoot("fs-safe-store-post-publication-settlement-");
    const filePath = path.join(root, "target");
    await fs.writeFile(filePath, "old");
    const store = fileStoreSync({ rootDir: root, durable: false });
    const realRename = fsSync.renameSync.bind(fsSync);
    const closed = spyOnStoreClose(false);
    vi.spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
      realRename(from, to);
      throw undefined;
    });

    const outcome = captureSync(() => store.write("target", "published"));
    expectAggregate(
      thrownValue(outcome),
      "Atomic file replace and close failed",
      (first) => expect(Object.is(first, undefined)).toBe(true),
      false,
    );
    expect(closed).toHaveBeenCalledOnce();
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("published");
    expect(await fs.readdir(root)).toEqual(["target"]);
  });
});
