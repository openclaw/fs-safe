import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import {
  ackJsonDurableQueueEntry,
  jsonDurableQueueEntryExists,
  loadJsonDurableQueueEntry,
  loadPendingJsonDurableQueueEntries,
  moveJsonDurableQueueEntryToFailed,
  resolveJsonDurableQueueEntryPaths,
  writeJsonDurableQueueEntry,
} from "../src/json-durable-queue.js";
import { createQueue } from "./helpers/durable-queue.js";
import { FsSafeError } from "../src/errors.js";
import {
  claimDurableQueueEntry,
  validateDurableQueueEntryPaths,
  type DurableQueueEntryPathsLike,
} from "../src/json-durable-queue-ownership.js";

const { tempRoot } = useTempDirs();

async function queue(id = "job") {
  return createQueue(await tempRoot("fs-safe-json-queue-"), id);
}

describe("durable JSON queues", () => {
  it("writes, migrates, loads, acks, and moves entries", async () => {
    const { queueDir, failedDir, paths } = await queue("entry-1");
    const write = (version: number) => writeJsonDurableQueueEntry({
      filePath: paths.jsonPath, entry: { id: "entry-1", version }, tempPrefix: "queue",
    });
    await write(1);
    await expect(jsonDurableQueueEntryExists(paths.jsonPath)).resolves.toBe(true);
    await expect(
      loadJsonDurableQueueEntry<{ id: string; version: number }>({
        paths,
        tempPrefix: "queue",
        read: async (entry) => ({ entry: { ...entry, version: 2 }, migrated: true }),
      }),
    ).resolves.toEqual({ id: "entry-1", version: 2 });
    await expect(fs.readFile(paths.processingPath!, "utf8")).resolves.toContain("\"version\": 2");

    await expect(
      loadPendingJsonDurableQueueEntries<{ id: string; version: number }>({
        queueDir,
        tempPrefix: "queue",
      }),
    ).resolves.toEqual([{ id: "entry-1", version: 2 }]);

    await ackJsonDurableQueueEntry(paths);
    await expect(jsonDurableQueueEntryExists(paths.jsonPath)).resolves.toBe(false);

    await write(3);
    await moveJsonDurableQueueEntryToFailed({ queueDir, failedDir, id: "entry-1" });
    await expect(fs.readFile(path.join(failedDir, "entry-1.json"), "utf8")).resolves.toContain(
      "\"version\": 3",
    );
  });

  it("skips bad pending entries and cleans stale temp files", async () => {
    const { queueDir } = await queue();
    await fs.writeFile(path.join(queueDir, "good.json"), JSON.stringify({ ok: true }), "utf8");
    await fs.writeFile(path.join(queueDir, "bad.json"), "{", "utf8");
    const tempPath = path.join(queueDir, "orphan.tmp");
    await fs.writeFile(tempPath, "tmp", "utf8");
    const old = new Date(Date.now() - 10_000);
    await fs.utimes(tempPath, old, old);

    await expect(
      loadPendingJsonDurableQueueEntries<{ ok: boolean }>({
        queueDir,
        tempPrefix: "queue",
        cleanupTmpMaxAgeMs: 1,
      }),
    ).resolves.toEqual([{ ok: true }]);
    await expect(fs.access(tempPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects whitespace-padded queue ids", async () => {
    const queueDir = path.join(await tempRoot("fs-safe-json-queue-"), "queue");
    expect(() => resolveJsonDurableQueueEntryPaths(queueDir, "job ")).toThrow();
    expect(() => resolveJsonDurableQueueEntryPaths(queueDir, " job")).toThrow();
  });

  itPosix("skips hardlinked pending entries", async () => {
    const { root, queueDir } = await queue();
    const outside = path.join(root, "outside.json");
    await fs.writeFile(outside, JSON.stringify({ leaked: true }), "utf8");
    await fs.link(outside, path.join(queueDir, "leak.json"));

    await expect(
      loadPendingJsonDurableQueueEntries<{ leaked: boolean }>({ queueDir, tempPrefix: "queue" }),
    ).resolves.toEqual([]);
  });
});

const validPaths = {
  jsonPath: "queue/job.json",
  deliveredPath: "queue/job.delivered",
  processingPath: "queue/job.processing",
};

describe("durable queue owned path records", () => {
  it.each(["jsonPath", "deliveredPath", "processingPath"] as const)(
    "rejects a mutable Buffer %s before filesystem admission",
    async (field) => {
      const lstat = vi.spyOn(fsSync, "lstatSync");
      const paths = { ...validPaths, [field]: Buffer.from(validPaths[field]) };
      await expect(claimDurableQueueEntry(paths as unknown as DurableQueueEntryPathsLike))
        .rejects.toMatchObject({ code: "invalid-path" });
      expect(lstat).not.toHaveBeenCalled();
      lstat.mockRestore();
    },
  );

  it("captures every path getter once before validating their primitive types", () => {
    const reads = { jsonPath: 0, deliveredPath: 0, processingPath: 0 };
    const paths = Object.fromEntries(Object.keys(reads).map((field) => [field, undefined]));
    for (const field of Object.keys(reads) as Array<keyof typeof reads>) {
      Object.defineProperty(paths, field, {
        enumerable: true,
        get() {
          reads[field] += 1;
          return field === "jsonPath" ? new String(validPaths[field]) : validPaths[field];
        },
      });
    }
    expect(() => validateDurableQueueEntryPaths(paths as unknown as DurableQueueEntryPathsLike))
      .toThrow(FsSafeError);
    expect(reads).toEqual({ jsonPath: 1, deliveredPath: 1, processingPath: 1 });
  });

  it("stores primitive snapshots independently of later caller mutation", () => {
    const paths = { ...validPaths };
    const owned = validateDurableQueueEntryPaths(paths);
    paths.jsonPath = "queue/decoy.json";
    expect(owned).toEqual(validPaths);
    expect(Object.isFrozen(owned)).toBe(true);
  });

  it("does not extend WeakSet trust through a copied Proxy wrapper", async () => {
    const owned = validateDurableQueueEntryPaths(validPaths);
    const wrapped = new Proxy({ ...owned }, {
      get(target, property, receiver) {
        if (property === "processingPath") return Buffer.from(target.processingPath);
        return Reflect.get(target, property, receiver);
      },
    });
    const lstat = vi.spyOn(fsSync, "lstatSync");
    await expect(claimDurableQueueEntry(wrapped as unknown as DurableQueueEntryPathsLike))
      .rejects.toMatchObject({ code: "invalid-path" });
    expect(lstat).not.toHaveBeenCalled();
    lstat.mockRestore();
  });
});
