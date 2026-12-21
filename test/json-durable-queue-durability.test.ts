import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  type JsonDurableQueueEntryPaths,
  ackJsonDurableQueueEntry,
  ensureJsonDurableQueueDirs,
  loadJsonDurableQueueEntry,
  moveJsonDurableQueueEntryToFailed,
  resolveJsonDurableQueueEntryPaths,
  writeJsonDurableQueueEntry,
} from "../src/json-durable-queue.js";
import { useSuiteFixture } from "./helpers/suite-fixture.js";

let suiteDirectory: string | undefined;
const runFixture = useSuiteFixture(async () => {
  suiteDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "fs-safe-queue-durability-"));
  return suiteDirectory;
}, async () => {
  if (suiteDirectory) await fs.rm(suiteDirectory, { recursive: true, force: true });
});

function queueTest(name: string, body: (suiteRoot: string) => Promise<void>): void {
  it(name, () => runFixture(async (suiteRoot) => {
    try {
      await body(suiteRoot);
    } finally {
      vi.restoreAllMocks();
    }
  }));
}

async function fixture(suiteRoot: string) {
  const root = await fs.mkdtemp(path.join(suiteRoot, "case-"));
  const queueDir = path.join(root, "queue");
  const failedDir = path.join(root, "failed");
  await ensureJsonDurableQueueDirs({ queueDir, failedDir });
  const paths = resolveJsonDurableQueueEntryPaths(queueDir, "job");
  await writeGeneration(paths.jsonPath, 1);
  return { queueDir, failedDir, paths };
}

function writeGeneration(filePath: string, generation: number) {
  return writeJsonDurableQueueEntry({ filePath, entry: { generation }, tempPrefix: "queue" });
}

function loadGeneration(paths: JsonDurableQueueEntryPaths) {
  return loadJsonDurableQueueEntry<{ generation: number }>({ paths, tempPrefix: "queue" });
}

function observeDirectorySyncs(events: string[]): void {
  const realOpen = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await realOpen(...args);
    const openedPath = path.resolve(args[0].toString());
    const realSync = handle.sync.bind(handle);
    vi.spyOn(handle, "sync").mockImplementation(async () => {
      events.push(`sync:${openedPath}`);
      await realSync();
    });
    return handle;
  });
}

function failDirectorySyncOnce(
  directoryPath: string,
  message: string,
  occurrence = 1,
): Error {
  const failure = Object.assign(new Error(message), { code: "EIO" });
  const target = path.resolve(directoryPath);
  const targetReal = fs.realpath(directoryPath).catch(() => target);
  const realOpen = fs.open.bind(fs);
  let syncCalls = 0;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await realOpen(...args);
    const openedPath = path.resolve(args[0].toString());
    if (openedPath !== target && openedPath !== await targetReal) return handle;
    const realSync = handle.sync.bind(handle);
    vi.spyOn(handle, "sync").mockImplementation(async () => {
      syncCalls += 1;
      if (syncCalls === occurrence) throw failure;
      await realSync();
    });
    return handle;
  });
  return failure;
}

describe("durable JSON queue transition durability", () => {
  queueTest("syncs claim and acknowledgement directory transitions in order", async (suiteRoot) => {
    const { queueDir, paths } = await fixture(suiteRoot);
    const events: string[] = [];
    const realLink = fs.link.bind(fs);
    const realRename = fs.rename.bind(fs);
    const realUnlink = fs.unlink.bind(fs);
    observeDirectorySyncs(events);
    vi.spyOn(fs, "link").mockImplementation(async (source, target) => {
      if (target === paths.processingPath) events.push("claim-link");
      await realLink(source, target);
    });
    vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (target === paths.deliveredPath) events.push("ack-rename");
      if (path.basename(target.toString()) === "entry") events.push("retire-rename");
      await realRename(source, target);
    });
    vi.spyOn(fs, "unlink").mockImplementation(async (target) => {
      if (target === paths.deliveredPath) events.push("ack-unlink");
      await realUnlink(target);
    });

    await loadGeneration(paths);
    const queueSync = `sync:${path.resolve(queueDir)}`;
    const retirementSync = `sync:${path.join(
      path.resolve(queueDir),
      ".fs-safe-retirements",
      "job.json",
    )}`;
    const retireIndex = events.indexOf("retire-rename");
    const retirementEvents = events.slice(retireIndex + 1);
    expect(retireIndex).toBeGreaterThan(-1);
    expect(retirementEvents.indexOf(retirementSync)).toBeLessThan(
      retirementEvents.indexOf(queueSync),
    );

    await ackJsonDurableQueueEntry(paths);

    expect(events.indexOf("claim-link")).toBeLessThan(events.indexOf(queueSync));
    const renameIndex = events.indexOf("ack-rename");
    const unlinkIndex = events.indexOf("ack-unlink");
    expect(renameIndex).toBeGreaterThan(-1);
    expect(unlinkIndex).toBeGreaterThan(renameIndex);
    expect(events.slice(renameIndex + 1, unlinkIndex)).toContain(queueSync);
    expect(events.slice(unlinkIndex + 1)).toContain(queueSync);
  });

  for (const [name, message, occurrence] of [
    ["propagates claim directory-sync failure and recovers the hardlink", "claim directory sync failed", 1],
    ["retries retirement-root sync failure before source retirement", "retirement root sync failed", 2],
  ] as const) {
    queueTest(name, async (suiteRoot) => {
      const { queueDir, paths } = await fixture(suiteRoot);
      failDirectorySyncOnce(queueDir, message, occurrence);

      await expect(loadGeneration(paths)).rejects.toThrow(message);
      await expect(fs.lstat(paths.processingPath!, { bigint: true })).resolves.toMatchObject({ nlink: 2n });
      if (occurrence === 2) {
        await expect(fs.stat(path.join(queueDir, ".fs-safe-retirements"))).resolves.toMatchObject({});
      }

      vi.restoreAllMocks();
      await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });
      await expect(fs.access(paths.jsonPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }

  queueTest("resyncs a restored replacement before deleting retirement evidence", async (suiteRoot) => {
    const { queueDir, paths } = await fixture(suiteRoot);
    await loadGeneration(paths);
    const recordPath = path.join(queueDir, ".fs-safe-retirements", "job.json");
    const entryPath = path.join(recordPath, "entry");
    await fs.mkdir(recordPath, { recursive: true, mode: 0o700 });
    await fs.writeFile(entryPath, JSON.stringify({ generation: 2 }));
    failDirectorySyncOnce(queueDir, "restore directory sync failed");

    await expect(loadGeneration(paths)).rejects.toThrow("restore directory sync failed");
    await expect(fs.lstat(entryPath, { bigint: true })).resolves.toMatchObject({ nlink: 2n });
    await expect(fs.lstat(paths.jsonPath, { bigint: true })).resolves.toMatchObject({ nlink: 2n });

    vi.restoreAllMocks();
    failDirectorySyncOnce(queueDir, "restore retry sync failed");
    await expect(loadGeneration(paths)).rejects.toThrow("restore retry sync failed");
    await expect(fs.lstat(entryPath, { bigint: true })).resolves.toMatchObject({ nlink: 2n });

    vi.restoreAllMocks();
    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });
    await expect(fs.access(entryPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toContain('"generation":2');
  });

  queueTest("propagates acknowledgement sync failure and resumes its delivered marker", async (suiteRoot) => {
    const { queueDir, paths } = await fixture(suiteRoot);
    await loadGeneration(paths);
    failDirectorySyncOnce(queueDir, "ack directory sync failed");

    await expect(ackJsonDurableQueueEntry(paths)).rejects.toThrow("ack directory sync failed");
    await expect(fs.access(paths.processingPath!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(paths.deliveredPath, "utf8")).resolves.toContain('"generation": 1');

    vi.restoreAllMocks();
    await expect(ackJsonDurableQueueEntry(paths)).resolves.toBeUndefined();
    await expect(fs.access(paths.deliveredPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  for (const [outcome, replacement] of [["completing", false], ["a generation mismatch", true]] as const) {
    queueTest(`resyncs acknowledgement retries after final marker unlink before ${outcome}`, async (suiteRoot) => {
      const { queueDir, paths } = await fixture(suiteRoot);
      await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });
      if (replacement) await writeGeneration(paths.jsonPath, 2);
      const pending = replacement ? await fs.readFile(paths.jsonPath) : undefined;
      const failure = failDirectorySyncOnce(queueDir, "ack final unlink sync failed", 2);

      await expect(ackJsonDurableQueueEntry(paths)).rejects.toBe(failure);
      if (pending) await expect(fs.readFile(paths.jsonPath)).resolves.toEqual(pending);
      else await expect(fs.access(paths.jsonPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.access(paths.processingPath!)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.access(paths.deliveredPath)).rejects.toMatchObject({ code: "ENOENT" });

      vi.restoreAllMocks();
      const retryFailure = failDirectorySyncOnce(queueDir, "ack retry sync failed");
      await expect(ackJsonDurableQueueEntry(paths)).rejects.toBe(retryFailure);
      if (pending) await expect(fs.readFile(paths.jsonPath)).resolves.toEqual(pending);

      vi.restoreAllMocks();
      if (pending) {
        await expect(ackJsonDurableQueueEntry(paths)).rejects.toMatchObject({
          code: "path-mismatch",
          message: "queue acknowledgement requires a processing claim",
        });
        await expect(fs.readFile(paths.jsonPath)).resolves.toEqual(pending);
      } else {
        await expect(ackJsonDurableQueueEntry(paths)).resolves.toBeUndefined();
      }
    });
  }

  queueTest("propagates quarantine sync failure and completes the retained hardlink", async (suiteRoot) => {
    const { queueDir, failedDir, paths } = await fixture(suiteRoot);
    await loadGeneration(paths);
    const quarantine = () => moveJsonDurableQueueEntryToFailed({ queueDir, failedDir, id: "job" });
    failDirectorySyncOnce(failedDir, "failed directory sync failed", 2);

    await expect(quarantine()).rejects.toThrow("failed directory sync failed");
    const failedPath = path.join(failedDir, "job.json");
    await expect(fs.lstat(paths.processingPath!, { bigint: true })).resolves.toMatchObject({ nlink: 2n });
    await expect(fs.lstat(failedPath, { bigint: true })).resolves.toMatchObject({ nlink: 2n });

    vi.restoreAllMocks();
    failDirectorySyncOnce(failedDir, "failed retry sync failed", 2);
    await expect(quarantine()).rejects.toThrow("failed retry sync failed");
    await expect(fs.lstat(paths.processingPath!, { bigint: true })).resolves.toMatchObject({ nlink: 2n });

    vi.restoreAllMocks();
    await expect(quarantine()).resolves.toBeUndefined();
    await expect(fs.access(paths.processingPath!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(failedPath, { bigint: true })).resolves.toMatchObject({ nlink: 1n });
  });

  queueTest("retries quarantine source-removal sync after the source path is gone", async (suiteRoot) => {
    const { queueDir, failedDir, paths } = await fixture(suiteRoot);
    await loadGeneration(paths);
    const quarantine = () => moveJsonDurableQueueEntryToFailed({ queueDir, failedDir, id: "job" });
    failDirectorySyncOnce(queueDir, "queue removal sync failed");

    await expect(quarantine()).rejects.toThrow("queue removal sync failed");
    const failedPath = path.join(failedDir, "job.json");
    await expect(fs.access(paths.processingPath!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(failedPath, { bigint: true })).resolves.toMatchObject({ nlink: 1n });

    vi.restoreAllMocks();
    failDirectorySyncOnce(queueDir, "queue removal retry sync failed");
    await expect(quarantine()).rejects.toThrow("queue removal retry sync failed");
    await expect(fs.access(paths.processingPath!)).rejects.toMatchObject({ code: "ENOENT" });

    vi.restoreAllMocks();
    await expect(quarantine()).resolves.toBeUndefined();
    await expect(fs.readFile(failedPath, "utf8")).resolves.toContain('"generation": 1');
  });

  queueTest("repairs failed-directory creation sync before quarantining on retry", async (suiteRoot) => {
    const root = await fs.mkdtemp(path.join(suiteRoot, "fs-safe-queue-failed-directory-retry-"));
    const queueDir = path.join(root, "queue");
    const failedDir = path.join(root, "a", "failed");
    await fs.mkdir(queueDir);
    const paths = resolveJsonDurableQueueEntryPaths(queueDir, "job");
    await writeGeneration(paths.jsonPath, 1);
    await loadGeneration(paths);
    const quarantine = () => moveJsonDurableQueueEntryToFailed({ queueDir, failedDir, id: "job" });
    const failedParent = path.join(await fs.realpath(root), "a");
    failDirectorySyncOnce(failedParent, "failed parent creation sync failed");

    await expect(quarantine()).rejects.toThrow("failed parent creation sync failed");
    const failedPath = path.join(failedDir, "job.json");
    await expect(fs.access(failedPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(paths.processingPath!, { bigint: true })).resolves.toMatchObject({ nlink: 1n });

    vi.restoreAllMocks();
    failDirectorySyncOnce(failedParent, "failed parent creation retry failed");
    await expect(quarantine()).rejects.toThrow("failed parent creation retry failed");
    await expect(fs.access(failedPath)).rejects.toMatchObject({ code: "ENOENT" });

    vi.restoreAllMocks();
    await expect(quarantine()).resolves.toBeUndefined();
    await expect(fs.readFile(failedPath, "utf8")).resolves.toContain('"generation": 1');
  });

  queueTest("syncs nested directory creation from the leaf to the trusted root", async (suiteRoot) => {
    const root = await fs.mkdtemp(path.join(suiteRoot, "fs-safe-queue-directory-order-"));
    const rootReal = await fs.realpath(root);
    const queueDir = path.join(root, "a", "b", "queue");
    const failedDir = path.join(root, "c", "failed");
    const events: string[] = [];
    observeDirectorySyncs(events);

    await ensureJsonDurableQueueDirs({ queueDir, failedDir });

    expect(events.slice(0, 4)).toEqual([
      `sync:${path.join(rootReal, "a", "b", "queue")}`,
      `sync:${path.join(rootReal, "a", "b")}`,
      `sync:${path.join(rootReal, "a")}`,
      `sync:${rootReal}`,
    ]);
  });

  queueTest("resyncs every nested ancestor edge after creation failure", async (suiteRoot) => {
    const root = await fs.mkdtemp(path.join(suiteRoot, "fs-safe-queue-nested-directory-sync-"));
    const queueDir = path.join(root, "a", "b", "queue");
    const failedDir = path.join(root, "c", "failed");
    const nestedParent = path.join(await fs.realpath(root), "a");
    failDirectorySyncOnce(nestedParent, "nested parent sync failed");

    await expect(ensureJsonDurableQueueDirs({ queueDir, failedDir })).rejects.toThrow("nested parent sync failed");
    await expect(fs.stat(queueDir)).resolves.toMatchObject({});

    vi.restoreAllMocks();
    failDirectorySyncOnce(nestedParent, "nested parent retry sync failed");
    await expect(ensureJsonDurableQueueDirs({ queueDir, failedDir })).rejects.toThrow("nested parent retry sync failed");

    vi.restoreAllMocks();
    await expect(ensureJsonDurableQueueDirs({ queueDir, failedDir })).resolves.toBeUndefined();
    await expect(fs.stat(failedDir)).resolves.toMatchObject({});
  });

  queueTest("reports directory creation sync failure after creating the directory", async (suiteRoot) => {
    const root = await fs.mkdtemp(path.join(suiteRoot, "fs-safe-queue-directory-sync-"));
    const queueDir = path.join(root, "queue");
    const failedDir = path.join(root, "failed");
    failDirectorySyncOnce(await fs.realpath(root), "queue parent sync failed");

    await expect(ensureJsonDurableQueueDirs({ queueDir, failedDir })).rejects.toThrow("queue parent sync failed");
    await expect(fs.stat(queueDir)).resolves.toMatchObject({});
    await expect(fs.access(failedDir)).rejects.toMatchObject({ code: "ENOENT" });

    vi.restoreAllMocks();
    await expect(ensureJsonDurableQueueDirs({ queueDir, failedDir })).resolves.toBeUndefined();
    await expect(fs.stat(failedDir)).resolves.toMatchObject({});
  });
});
