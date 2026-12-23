import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadJsonDurableQueueEntry,
  loadPendingJsonDurableQueueEntries,
  readJsonDurableQueueEntry,
  resolveJsonDurableQueueEntryPaths,
} from "../src/json-durable-queue.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const falsyFailures = [undefined, null, false, 0, -0, 0n, NaN, ""];
beforeEach(() => configureFsSafeNative({ mode: "off" }));
afterEach(() => { vi.restoreAllMocks(); configureFsSafeNative({ mode: "auto" }); });

// Start a real close before injecting failure; join it before assertions so
// synchronous adapter throws cannot leak descriptors or rely on disk failure.
function observeReadClose(
  filePath: string,
  closeFailure?: { value: unknown; mode: "reject" | "throw" },
  onOpen?: (openedPath: string, handle: fs.FileHandle) => void,
) {
  const records: { handle: fs.FileHandle; close: ReturnType<typeof vi.fn>; closed: Promise<void>[] }[] = [];
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === filePath) {
      const actualClose = handle.close.bind(handle);
      const closed: Promise<void>[] = [];
      const close = vi.spyOn(handle, "close").mockImplementation(() => {
        const pendingClose = actualClose();
        closed.push(pendingClose);
        if (closeFailure?.mode === "throw") throw closeFailure.value;
        return pendingClose.then(() => { if (closeFailure) throw closeFailure.value; });
      });
      records.push({ handle, close, closed });
    }
    onOpen?.(String(args[0]), handle);
    return handle;
  });
  return records;
}

async function expectClosed(records: ReturnType<typeof observeReadClose>) {
  expect(records).toHaveLength(1);
  expect(records[0]!.close).toHaveBeenCalledTimes(1);
  await Promise.all(records[0]!.closed);
  expect(records[0]!.handle.fd).toBe(-1);
}

async function rejectionAfterClose(operation: Promise<unknown>, records: ReturnType<typeof observeReadClose>) {
  const [outcome] = await Promise.allSettled([operation]);
  await expectClosed(records);
  if (outcome.status !== "rejected") throw new Error("expected the queue operation to reject");
  return outcome.reason;
}

async function entryFile(bytes = "{}") {
  const filePath = path.join(await tempRoot("fs-safe-queue-close-"), "entry.json");
  await fs.writeFile(filePath, bytes);
  return filePath;
}

async function processingJob(bytes = "{}") {
  const queueDir = await tempRoot("fs-safe-queue-processing-");
  const paths = resolveJsonDurableQueueEntryPaths(queueDir, "job");
  await fs.writeFile(paths.processingPath!, bytes);
  return { queueDir, paths, options: { paths, tempPrefix: "queue" } };
}

describe.each(["reject", "throw"] as const)("durable queue close-error precedence (%s)", mode => {
  it.each(["descriptor", "read"] as const)("preserves a %s failure when close also rejects", async boundary => {
    const filePath = await entryFile();
    const primary = Object.assign(new Error(`${boundary} failed`), { code: "EACCES" });
    const closeFailure = Object.assign(new Error("read close failed"), { code: "EIO" });
    const records = observeReadClose(filePath, { value: closeFailure, mode });
    const stat = fsSync.fstatSync.bind(fsSync);
    vi.spyOn(fsSync, "fstatSync").mockImplementation((fd, options) => {
      if (fd === records[0]?.handle.fd) {
        if (boundary === "descriptor") throw primary;
        vi.spyOn(records[0]!.handle, "read").mockRejectedValue(primary);
      }
      return stat(fd, options);
    });

    const reason = await rejectionAfterClose(readJsonDurableQueueEntry(filePath), records);
    expect(reason).toBe(primary);
  });

  it("preserves the parse failure from malformed bytes when close also rejects", async () => {
    const filePath = await entryFile("{");
    const records = observeReadClose(filePath, { value: new Error("read close failed"), mode });

    const reason = await rejectionAfterClose(readJsonDurableQueueEntry(filePath), records);
    expect(reason).toBeInstanceOf(SyntaxError);
  });

  it.each(falsyFailures)("preserves a falsy callback rejection (%s) when close also rejects", async primary => {
    const { paths } = await processingJob();
    const records = observeReadClose(paths.processingPath!, { value: new Error("read close failed"), mode });

    const reason = await rejectionAfterClose(loadJsonDurableQueueEntry({
      paths, tempPrefix: "queue", read: async () => { throw primary; },
    }), records);
    expect(reason).toBe(primary);
  });

  it.each(["single", "batch"] as const)("preserves a %s migration failure when close also rejects", async loader => {
    const { paths, queueDir } = await processingJob();
    const primary = Object.assign(new Error("migration staging sync failed"), { code: "EIO" });
    let injected = false;
    const records = observeReadClose(paths.processingPath!, { value: new Error("read close failed"), mode }, (openedPath, handle) => {
      if (openedPath.endsWith(".tmp")) {
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          injected = true;
          throw primary;
        });
      }
    });
    const read = async () => ({ entry: { migrated: true }, migrated: true });
    const operation = loader === "single"
      ? loadJsonDurableQueueEntry({ paths, tempPrefix: "queue", read })
      : loadPendingJsonDurableQueueEntries({ queueDir, tempPrefix: "queue", read });

    const reason = await rejectionAfterClose(operation, records);
    expect(injected).toBe(true);
    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toBe("{}");
    expect(reason).toBe(primary);
  });

  it("reports a lone close failure after a successful read", async () => {
    const filePath = await entryFile();
    const closeFailure = new Error("read close failed");
    const records = observeReadClose(filePath, { value: closeFailure, mode });

    const reason = await rejectionAfterClose(readJsonDurableQueueEntry(filePath), records);
    expect(reason).toBe(closeFailure);
  });

  it("preserves a falsy callback failure when close succeeds", async () => {
    const { paths } = await processingJob();
    const records = observeReadClose(paths.processingPath!);

    const reason = await rejectionAfterClose(loadJsonDurableQueueEntry({
      paths, tempPrefix: "queue", read: async () => { throw undefined; },
    }), records);
    expect(reason).toBeUndefined();
  });

  it.each(falsyFailures)("reports a lone falsy close failure (%s) after a successful read", async value => {
    const filePath = await entryFile();
    const records = observeReadClose(filePath, { value, mode });

    const reason = await rejectionAfterClose(readJsonDurableQueueEntry(filePath), records);
    expect(reason).toBe(value);
  });
});

describe("queue missing-entry error boundary", () => {
  it.each(["callback", "read getter", "result getter", "budget getter"])(
    "propagates ENOENT from a %s unchanged", async boundary => {
      const { paths, options } = await processingJob('{"version":1}\n');
      const failure = Object.assign(new Error("auxiliary input missing"), { code: "ENOENT" });
      const read = vi.fn(async function(this: unknown) {
        expect(this).toBe(options);
        if (boundary === "callback") throw failure;
        return { get entry() { throw failure; } };
      });
      if (boundary === "read getter" || boundary === "budget getter") {
        Object.defineProperty(options, boundary === "read getter" ? "read" : "maxBytes", {
          get() { expect(this).toBe(options); throw failure; },
        });
      } else Object.assign(options, { read });
      await expect(loadJsonDurableQueueEntry(options)).rejects.toBe(failure);
      await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toBe('{"version":1}\n');
      await expect(fs.access(paths.deliveredPath!)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("keeps ordinary batch callback errors skippable", async () => {
    const { queueDir, paths } = await processingJob('{"version":1}\n');
    const failure = { code: "ENOENT", marker: "caller" };
    await expect(loadPendingJsonDurableQueueEntries({
      queueDir, tempPrefix: "queue", read: async () => { throw failure; },
    })).resolves.toEqual([]);
    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toBe('{"version":1}\n');
  });

  it.each(["claim", "migration"])("propagates an owned %s sync failure", async boundary => {
    const { queueDir, paths, options } = await processingJob('{"version":1}\n');
    const failure = Object.assign(new Error("owned sync failed"), { code: "ENOENT" });
    const read = vi.fn(async () => ({ entry: { version: 2 }, migrated: true }));
    let injected = false;
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (boundary === "claim" ? args[0] === queueDir : String(args[0]).endsWith(".tmp")) {
        vi.spyOn(handle, "sync").mockImplementation(async () => { injected = true; throw failure; });
      }
      return handle;
    });
    await expect(loadJsonDurableQueueEntry({ ...options, read })).rejects.toBe(failure);
    expect(injected).toBe(true);
    expect(read).toHaveBeenCalledTimes(boundary === "claim" ? 0 : 1);
    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toBe('{"version":1}\n');
    vi.restoreAllMocks();
    await expect(loadJsonDurableQueueEntry({ ...options, read })).resolves.toEqual({ version: 2 });
  });

  it("keeps a processing file removed before read-open nullable", async () => {
    const { paths, options } = await processingJob('{"version":1}\n');
    const read = vi.fn(async (entry: unknown) => ({ entry }));
    const open = fs.open;
    let removed = false;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === paths.processingPath) {
        fsSync.unlinkSync(paths.processingPath!);
        removed = true;
      }
      return await open(...args);
    });
    await expect(loadJsonDurableQueueEntry({ ...options, read })).resolves.toBeNull();
    expect(removed).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});
