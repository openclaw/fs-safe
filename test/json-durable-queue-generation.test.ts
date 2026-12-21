import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type JsonDurableQueueEntryPaths,
  ackJsonDurableQueueEntry,
  ensureJsonDurableQueueDirs,
  loadJsonDurableQueueEntry,
  loadPendingJsonDurableQueueEntries,
  moveJsonDurableQueueEntryToFailed,
  readJsonDurableQueueEntry,
  resolveJsonDurableQueueEntryPaths,
  writeJsonDurableQueueEntry,
} from "../src/json-durable-queue.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();

afterEach(() => {
  configureFsSafeNative({ mode: "auto" });
  vi.restoreAllMocks();
});

async function queueFixture(id = "job") {
  const root = await tempRoot("fs-safe-queue-generation-");
  const queueDir = path.join(root, "queue");
  const failedDir = path.join(root, "failed");
  await ensureJsonDurableQueueDirs({ queueDir, failedDir });
  const paths = resolveJsonDurableQueueEntryPaths(queueDir, id);
  return { queueDir, failedDir, paths };
}

function writeGeneration(filePath: string, generation: number) {
  return writeJsonDurableQueueEntry({ filePath, entry: { generation }, tempPrefix: "queue" });
}

function loadGeneration(paths: JsonDurableQueueEntryPaths) {
  return loadJsonDurableQueueEntry<{ generation: number }>({ paths, tempPrefix: "queue" });
}

function loadPending(queueDir: string) {
  return loadPendingJsonDurableQueueEntries<{ generation: number }>({ queueDir, tempPrefix: "queue" });
}

async function claimedJob() {
  const { queueDir, failedDir, paths } = await queueFixture();
  await writeGeneration(paths.jsonPath, 1);
  await loadGeneration(paths);
  return {
    paths,
    failedPath: path.join(failedDir, "job.json"),
    quarantine: () => moveJsonDurableQueueEntryToFailed({ queueDir, failedDir, id: "job" }),
  };
}

describe("durable queue generation ownership", () => {
  it("does not overwrite a concurrent processing claim", async () => {
    const { paths } = await queueFixture();
    await writeGeneration(paths.processingPath!, 1);
    await writeGeneration(paths.jsonPath, 2);

    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });

    await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toContain('"generation": 2');
    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toContain('"generation": 1');
  });

  it("claims entries addressed through relative queue paths", async () => {
    const { queueDir } = await queueFixture();
    const relativePaths = resolveJsonDurableQueueEntryPaths(
      path.relative(process.cwd(), queueDir),
      "relative-job",
    );
    await writeGeneration(relativePaths.jsonPath, 1);

    await expect(loadGeneration(relativePaths)).resolves.toEqual({ generation: 1 });
  });

  it("claims near-limit queue ids without expanding their path component", async () => {
    const { paths } = await queueFixture("x".repeat(240));
    await writeGeneration(paths.jsonPath, 1);

    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });

    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toContain('"generation": 1');
  });

  it("atomically claims one generation while a producer replaces the source", async () => {
    const { queueDir, paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    const link = fs.link.bind(fs);
    const rename = fs.rename.bind(fs);
    let intercepted = false;
    vi.spyOn(fs, "link").mockImplementation(async (sourcePath, targetPath) => {
      if (!intercepted && sourcePath === paths.jsonPath && targetPath === paths.processingPath) {
        intercepted = true;
        const replacementPath = path.join(queueDir, ".replacement.tmp");
        await fs.writeFile(replacementPath, JSON.stringify({ generation: 2 }));
        await rename(replacementPath, paths.jsonPath);
        await link(paths.jsonPath, paths.processingPath!);
        const newerPath = path.join(queueDir, ".newer.tmp");
        await fs.writeFile(newerPath, JSON.stringify({ generation: 3 }));
        await rename(newerPath, paths.jsonPath);
        return;
      }
      return await link(sourcePath, targetPath);
    });

    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 2 });

    await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toContain('"generation":3');
    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toContain('"generation":2');
  });

  it("retires a duplicate source left after hardlink claim", async () => {
    const { paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    await fs.link(paths.jsonPath, paths.processingPath!);

    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });
    await expect(fs.access(paths.jsonPath)).rejects.toMatchObject({ code: "ENOENT" });

    await ackJsonDurableQueueEntry(paths);
    await expect(loadGeneration(paths)).resolves.toBeNull();
  });

  it("cleans an empty retirement record before claiming", async () => {
    const { queueDir, paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    const recordPath = path.join(queueDir, ".fs-safe-retirements", "job.json");
    await fs.mkdir(recordPath, { recursive: true, mode: 0o700 });

    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });

    await expect(fs.access(recordPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("recovers a source retirement interrupted after claiming", async () => {
    const { queueDir, paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    await fs.link(paths.jsonPath, paths.processingPath!);
    const recordPath = path.join(queueDir, ".fs-safe-retirements", "job.json");
    const entryPath = path.join(recordPath, "entry");
    await fs.mkdir(recordPath, { recursive: true, mode: 0o700 });
    await fs.rename(paths.jsonPath, entryPath);

    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });

    await expect(fs.access(entryPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(paths.processingPath!, { bigint: true })).resolves.toMatchObject({ nlink: 1n });
  });

  it.each(["stale", "interrupted"] as const)("batch load preserves the next generation after a %s delivered marker", async marker => {
    const { queueDir, paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    await loadGeneration(paths);
    if (marker === "stale") {
      await fs.copyFile(paths.processingPath!, paths.deliveredPath);
      await fs.unlink(paths.processingPath!);
    } else {
      await fs.rename(paths.processingPath!, paths.deliveredPath);
    }
    await writeGeneration(paths.jsonPath, 2);
    if (marker === "stale") await loadGeneration(paths);

    await expect(loadPending(queueDir)).resolves.toEqual([{ generation: 2 }]);
    await expect(fs.access(paths.deliveredPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toContain('"generation": 2');
  });

  it("acknowledges current processing after cleaning a stale delivered marker", async () => {
    const { paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    await loadGeneration(paths);
    await fs.copyFile(paths.processingPath!, paths.deliveredPath);
    await fs.unlink(paths.processingPath!);
    await writeGeneration(paths.jsonPath, 2);
    await loadGeneration(paths);

    await ackJsonDurableQueueEntry(paths);

    await expect(fs.access(paths.deliveredPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(paths.processingPath!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(paths.jsonPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects direct-read acknowledgement without a processing claim", async () => {
    const { paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    await expect(readJsonDurableQueueEntry<{ generation: number }>(paths.jsonPath)).resolves.toEqual({
      generation: 1,
    });

    await expect(ackJsonDurableQueueEntry(paths)).rejects.toThrow(
      "queue acknowledgement requires a processing claim",
    );

    await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toContain('"generation": 1');
    await expect(fs.access(paths.deliveredPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("acknowledges only the generation claimed by load", async () => {
    const { paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 1 });
    await writeGeneration(paths.jsonPath, 2);

    await ackJsonDurableQueueEntry(paths);

    await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toContain('"generation": 2');
    await expect(fs.access(paths.processingPath!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(paths.deliveredPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(loadGeneration(paths)).resolves.toEqual({ generation: 2 });
  });

  it("quarantines the claimed generation without moving its replacement", async () => {
    const { paths, failedPath, quarantine } = await claimedJob();
    await writeGeneration(paths.jsonPath, 2);

    await quarantine();

    await expect(fs.readFile(failedPath, "utf8")).resolves.toContain('"generation": 1');
    await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toContain('"generation": 2');
  });

  it("completes an interrupted hardlink quarantine", async () => {
    const { paths, failedPath, quarantine } = await claimedJob();
    await fs.link(paths.processingPath!, failedPath);

    await expect(quarantine()).resolves.toBeUndefined();

    await expect(fs.access(paths.processingPath!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(failedPath, "utf8")).resolves.toContain('"generation": 1');
    await expect(fs.lstat(failedPath, { bigint: true })).resolves.toMatchObject({ nlink: 1n });
  });

  it("preserves prior quarantine evidence on a destination collision", async () => {
    const { paths, failedPath, quarantine } = await claimedJob();
    await fs.writeFile(failedPath, JSON.stringify({ generation: "older-failure" }));

    await expect(quarantine()).rejects.toBeDefined();
    await expect(fs.readFile(failedPath, "utf8")).resolves.toContain("older-failure");
    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toContain('"generation": 1');
  });

  it("does not treat identical failed content as generation ownership", async () => {
    const { paths, failedPath, quarantine } = await claimedJob();
    await fs.copyFile(paths.processingPath!, failedPath);

    await expect(quarantine()).rejects.toBeDefined();

    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toContain('"generation": 1');
    const processing = await fs.lstat(paths.processingPath!, { bigint: true });
    const failed = await fs.lstat(failedPath, { bigint: true });
    expect({ dev: processing.dev, ino: processing.ino }).not.toEqual({
      dev: failed.dev,
      ino: failed.ino,
    });
  });

  it("resumes a claimed generation before a queued replacement", async () => {
    const { queueDir, paths } = await queueFixture();
    await writeGeneration(paths.jsonPath, 1);
    const seenPaths: string[] = [];
    await loadJsonDurableQueueEntry({
      paths,
      tempPrefix: "queue",
      read: async (entry, filePath) => {
        seenPaths.push(filePath);
        return { entry };
      },
    });
    await writeGeneration(paths.jsonPath, 2);

    await expect(loadPending(queueDir)).resolves.toEqual([{ generation: 1 }]);
    expect(seenPaths).toEqual([paths.jsonPath]);

    await ackJsonDurableQueueEntry(paths);
    await expect(loadPending(queueDir)).resolves.toEqual([{ generation: 2 }]);
  });
});
