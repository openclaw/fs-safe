import fsSync from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  replaceFileAtomic,
  replaceFileAtomicSync,
  type ReplaceFileAtomicFileSystem,
  type ReplaceFileAtomicSyncFileSystem,
} from "../src/atomic.js";
import { FsSafeError } from "../src/errors.js";
import { FAILURE_VALUES, captureAsync, captureSync, thrownValue, type Captured } from "./helpers/atomic-settlement.js";
import { useTempDirs } from "./helpers/vitest.js";
import { bindHandle } from "./helpers/file-handle-proxy.js";

const { tempRoot } = useTempDirs();
const DESTINATION_WRITE_FLAGS =
  fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL;
const FALSY_FAILURES = [undefined, null, false, 0, -0, 0n, "", Number.NaN] as const;
const CLOSE_FAILURES = [new Error("destination close failed"), ...FALSY_FAILURES] as const;

type AdapterOptions = {
  dest: string;
  closeFailure: unknown;
  operationFailure?: { value: unknown };
};

function isDestinationWriter(candidate: fsSync.PathLike, flags: string | number | undefined, dest: string): boolean {
  return String(candidate) === dest && typeof flags === "number" &&
    (flags & DESTINATION_WRITE_FLAGS) === DESTINATION_WRITE_FLAGS;
}

function asyncAdapter({ dest, closeFailure, operationFailure }: AdapterOptions): { fileSystem: ReplaceFileAtomicFileSystem; closeAttempts: () => number } {
  let attempts = 0;
  const promises = {
    ...fs,
    async rename() {
      throw Object.assign(new Error("force copy fallback"), { code: "EPERM" });
    },
    async open(...args: Parameters<typeof fs.open>) {
      const handle = await fs.open(...args);
      if (!isDestinationWriter(args[0], args[1], dest)) return handle;
      return bindHandle(handle, {
        ...(operationFailure ? {
          async writeFile() { throw operationFailure.value; },
        } : {}),
        async close() {
          attempts += 1;
          await handle.close();
          throw closeFailure;
        },
      });
    },
  };
  return { fileSystem: { promises }, closeAttempts: () => attempts };
}

function syncAdapter({ dest, closeFailure, operationFailure }: AdapterOptions): { fileSystem: ReplaceFileAtomicSyncFileSystem; closeAttempts: () => number } {
  let destinationFd: number | undefined;
  let attempts = 0;
  const fileSystem: ReplaceFileAtomicSyncFileSystem = {
    ...fsSync,
    renameSync() {
      throw Object.assign(new Error("force copy fallback"), { code: "EPERM" });
    },
    openSync(candidate, flags, mode) {
      const fd = fsSync.openSync(candidate, flags, mode);
      if (isDestinationWriter(candidate, flags, dest)) destinationFd = fd;
      return fd;
    },
    writeSync(fd: number, ...args: unknown[]) {
      if (fd === destinationFd && operationFailure) {
        throw operationFailure.value;
      }
      return Reflect.apply(fsSync.writeSync, fsSync, [fd, ...args]);
    },
    closeSync(fd) {
      if (fd !== destinationFd) return fsSync.closeSync(fd);
      attempts += 1;
      fsSync.closeSync(fd);
      throw closeFailure;
    },
  };
  return { fileSystem, closeAttempts: () => attempts };
}

describe.each(["async", "sync"] as const)("unsynchronized %s copy-fallback destination close settlement", (mode) => {
  it.each([
    { scenario: "close-only failure", failures: CLOSE_FAILURES, earlierFailure: false },
    { scenario: "earlier operation failure", failures: FALSY_FAILURES, earlierFailure: true },
  ])("preserves exact $scenario settlement across destination layouts", async ({ failures, earlierFailure }) => {
    const root = await tempRoot(`fs-safe-copy-close-${mode}-`);
    let executions = 0;
    for (const [failureIndex, failure] of failures.entries()) {
      for (const [layout, restore] of [
        ["absent", "none"], ["existing", "none"], ["absent-restore", "restore-original"],
      ] as const) {
        const dest = path.join(root, `${failureIndex}-${layout}`);
        if (layout === "existing") await fs.writeFile(dest, "original");
        const params = {
          dest,
          closeFailure: earlierFailure ? new Error("close failed") : failure,
          operationFailure: earlierFailure ? { value: failure } : undefined,
        };
        let tempPath: string | undefined;
        const options = {
          filePath: dest,
          content: "replacement",
          copyFallbackOnPermissionError: true,
          copyFallbackRestore: restore,
          maxRestoreBytes: 64,
          syncTempFile: false,
          syncParentDir: false,
        };
        let settlement: Captured;
        let closeAttempts: () => number;
        if (mode === "async") {
          const adapter = asyncAdapter(params);
          closeAttempts = adapter.closeAttempts;
          settlement = await captureAsync(() => replaceFileAtomic({
            ...options,
            fileSystem: adapter.fileSystem,
            beforeRename: async (receipt) => { tempPath = receipt.tempPath; },
          }));
        } else {
          const adapter = syncAdapter(params);
          closeAttempts = adapter.closeAttempts;
          settlement = captureSync(() => replaceFileAtomicSync({
            ...options,
            fileSystem: adapter.fileSystem,
            beforeRename: (receipt) => { tempPath = receipt.tempPath; },
          }));
        }
        executions += 1;

        expect(thrownValue(settlement)).toBe(failure);
        expect(closeAttempts()).toBe(1);
        await expect(fs.readFile(dest, "utf8")).resolves.toBe(earlierFailure ? "" : "replacement");
        expect(tempPath).toBeDefined();
        expect(fsSync.existsSync(tempPath!)).toBe(false);
      }
    }
    expect(executions).toBe(earlierFailure ? 24 : 27);
  });
});

const PRIMARY_FAILURES = [
  { label: "Error with cause", value: new FsSafeError("path-mismatch", "primary admission failure", { cause: new Error("primary cause") }) },
  ...FAILURE_VALUES.filter(({ value }) => !value),
] as const;
const PHASES = ["source-admission", "source-read", "hardlink-admission", "restore-admission"] as const;
type Phase = typeof PHASES[number];
type Delivery = "throw" | "reject";
const CLOSE_CASES = PRIMARY_FAILURES.flatMap(failure =>
  (["throw", "reject"] as const).map(delivery => ({ ...failure, delivery })));

async function runPublicAdapter(params: {
  dest: string;
  phase: Phase;
  delivery: Delivery;
  closeFailure: unknown;
  primary?: { value: unknown };
}) {
  let stage: string | undefined;
  let closeCalls = 0;
  const borrowed: FileHandle[] = [];
  const fileSystem: ReplaceFileAtomicFileSystem = {
    promises: {
      ...fs,
      async rename() {
        throw Object.assign(new Error("force copy fallback"), { code: "EPERM" });
      },
      async open(...args: Parameters<typeof fs.open>) {
        const handle = await fs.open(...args);
        const isSource = String(args[0]) === stage && typeof args[1] === "number";
        const selected = params.phase.startsWith("source")
          ? isSource
          : String(args[0]) === params.dest;
        if (!selected) return handle;
        borrowed.push(handle);
        const fail = () => { throw params.primary!.value; };
        return bindHandle(handle, {
          ...(params.primary ? params.phase === "source-read"
            ? { read: fail as FileHandle["read"] }
            : { stat: fail as FileHandle["stat"] }
            : {}),
          close() {
            closeCalls += 1;
            if (params.delivery === "throw") throw params.closeFailure;
            return Promise.reject(params.closeFailure);
          },
        });
      },
    },
  };
  let outcome: { ok: true; method: string } | { ok: false; error: unknown };
  try {
    const result = await replaceFileAtomic({
      filePath: params.dest,
      content: "replacement",
      fileSystem,
      copyFallbackOnPermissionError: true,
      ...(params.phase === "hardlink-admission" ? { destinationHardlinks: "reject" } : {}),
      ...(params.phase === "restore-admission" ? {
        copyFallbackRestore: "restore-original",
        maxRestoreBytes: 64,
      } : {}),
      syncTempFile: false,
      beforeRename: async (receipt) => { stage = receipt.tempPath; },
    });
    outcome = { ok: true, method: result.method };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    // Injected close failures intentionally leave the real handles for the fixture.
    await Promise.all(borrowed.map(handle => handle.close()));
  }
  return { outcome, closeCalls, stage };
}

describe.each(PHASES)("async copy-fallback %s close precedence", (phase) => {
  it.each(CLOSE_CASES)("preserves $label when close uses $delivery", async ({ value, delivery }) => {
    const root = await tempRoot("fs-safe-async-copy-close-primary-");
    const dest = path.join(root, delivery);
    await fs.writeFile(dest, "original");
    const result = await runPublicAdapter({
      dest,
      phase,
      delivery,
      closeFailure: new Error("secondary close failure"),
      primary: { value },
    });

    expect(result.outcome.ok).toBe(false);
    if (!result.outcome.ok) expect(Object.is(result.outcome.error, value)).toBe(true);
    expect(result.closeCalls).toBe(1);
    await expect(fs.readFile(dest, "utf8")).resolves.toBe("original");
    expect(result.stage).toBeDefined();
    expect(fsSync.existsSync(result.stage!)).toBe(false);
  });
});

describe("async copy-fallback source best-effort close", () => {
  it.each(CLOSE_CASES)("does not promote $label when close uses $delivery after a successful source read", async ({ value, delivery }) => {
    const root = await tempRoot("fs-safe-async-copy-close-source-");
    const dest = path.join(root, delivery);
    await fs.writeFile(dest, "original");
    const result = await runPublicAdapter({
      dest,
      phase: "source-read",
      delivery,
      closeFailure: value,
    });

    expect(result.outcome).toEqual({ ok: true, method: "copy-fallback" });
    expect(result.closeCalls).toBe(1);
    await expect(fs.readFile(dest, "utf8")).resolves.toBe("replacement");
    expect(result.stage).toBeDefined();
    expect(fsSync.existsSync(result.stage!)).toBe(false);
  });
});
