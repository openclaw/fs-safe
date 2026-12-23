import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadJsonDurableQueueEntry,
  loadPendingJsonDurableQueueEntries,
  resolveJsonDurableQueueEntryPaths,
  writeJsonDurableQueueEntry,
} from "../src/json-durable-queue.js";
import { createQueue } from "./helpers/durable-queue.js";
import { itPosix, useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => vi.restoreAllMocks());

describe("durable queue post-sync publication identity", () => {
  for (const operation of ["enqueue", "single-migration", "batch-migration"] as const) {
    itPosix.each([false, true])(`${operation} rejects a swap during directory sync (same bytes=%s)`, async (sameBytes) => {
      const root = await tempRoot("fs-safe-queue-post-sync-");
      const queueDir = path.join(root, "queue");
      await fs.mkdir(queueDir, { mode: 0o700 });
      const paths = resolveJsonDurableQueueEntryPaths(queueDir, "job");
      const target = operation === "enqueue" ? paths.jsonPath : paths.processingPath!;
      if (operation !== "enqueue") await fs.writeFile(target, '{"generation":1}');
      const published = JSON.stringify({ generation: 2 }, null, 2);
      const replacement = sameBytes ? published : '{"generation":"foreign"}';
      const foreign = path.join(root, "foreign");
      const saved = path.join(root, "saved");
      await fs.writeFile(foreign, replacement);
      const foreignIdentity = await fs.lstat(foreign, { bigint: true });
      const realOpen = fs.open.bind(fs);
      const realRename = fs.rename.bind(fs);
      let didPublish = false;
      let didSwap = false;
      vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
        await realRename(source, destination);
        if (destination === target) didPublish = true;
      });
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        if (args[0].toString() === queueDir) {
          const realSync = handle.sync.bind(handle);
          vi.spyOn(handle, "sync").mockImplementation(async () => {
            await realSync();
            if (didPublish && !didSwap) {
              didSwap = true;
              await realRename(target, saved);
              await realRename(foreign, target);
            }
          });
        }
        return handle;
      });
      const read = async () => ({ entry: { generation: 2 }, migrated: true });
      const write = operation === "enqueue"
        ? () => writeJsonDurableQueueEntry({ filePath: target, entry: { generation: 2 }, tempPrefix: "queue" })
        : operation === "single-migration"
          ? () => loadJsonDurableQueueEntry({ paths, tempPrefix: "queue", read })
          : () => loadPendingJsonDurableQueueEntries({ queueDir, tempPrefix: "queue", read });

      await expect(write()).rejects.toMatchObject({ code: "path-mismatch" });

      expect(didSwap).toBe(true);
      await expect(fs.readFile(saved, "utf8")).resolves.toBe(published);
      await expect(fs.readFile(target, "utf8")).resolves.toBe(replacement);
      const current = await fs.lstat(target, { bigint: true });
      expect({ dev: current.dev, ino: current.ino }).toEqual({ dev: foreignIdentity.dev, ino: foreignIdentity.ino });
      expect((await fs.readdir(queueDir)).some((name) => name.endsWith(".tmp"))).toBe(false);
    });
  }
});

async function fixture(existing = false) {
  const { queueDir, paths } = await createQueue(await tempRoot("fs-safe-queue-enqueue-durability-"));
  if (existing) await fs.writeFile(paths.jsonPath, '{"generation":1}\n', { mode: 0o600 });
  const write = () => writeJsonDurableQueueEntry({
    filePath: paths.jsonPath,
    entry: { generation: 2 },
    tempPrefix: "queue",
  });
  return { queueDir, paths, write };
}

function observeWrite(filePath: string, failAt?: "temp-sync" | "parent-sync" | "parent-open", failure?: Error) {
  const events: string[] = [];
  const realOpen = fs.open.bind(fs);
  const realRename = fs.rename.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    if (failAt === "parent-open" && events.includes("publish") && args[0].toString() === path.dirname(filePath)) {
      throw failure;
    }
    const handle = await realOpen(...args);
    const realSync = handle.sync.bind(handle);
    const event = (await handle.stat()).isDirectory() ? "parent-sync" : "temp-sync";
    vi.spyOn(handle, "sync").mockImplementation(async () => {
      events.push(event);
      if (event === failAt) throw failure;
      await realSync();
    });
    return handle;
  });
  vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
    await realRename(source, target);
    if (target === filePath) events.push("publish");
  });
  return events;
}

describe("durable JSON queue enqueue durability", () => {
  it("syncs the temp file, publishes, then syncs the parent exactly once", async () => {
    const { paths, write } = await fixture();
    const events = observeWrite(paths.jsonPath);

    await write();

    expect(events).toEqual(["temp-sync", "publish", "parent-sync"]);
    await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toBe('{\n  "generation": 2\n}');
    if (process.platform !== "win32") {
      expect((await fs.stat(paths.jsonPath)).mode & 0o777).toBe(0o600);
    }
  });

  it.each([false, true])("propagates parent sync errors and retries after publication (existing=%s)", async (existing) => {
    const { queueDir, paths, write } = await fixture(existing);
    for (const phase of ["initial", "retry"]) {
      const failure = Object.assign(new Error(`${phase} enqueue directory sync failed`), { code: "EIO" });
      const events = observeWrite(paths.jsonPath, "parent-sync", failure);

      await expect(write()).rejects.toBe(failure);

      expect(events).toEqual(["temp-sync", "publish", "parent-sync"]);
      await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toBe('{\n  "generation": 2\n}');
      await expect(fs.readdir(queueDir)).resolves.toEqual(["job.json"]);
      vi.restoreAllMocks();
    }
    const events = observeWrite(paths.jsonPath);
    await expect(write()).resolves.toBeUndefined();
    expect(events).toEqual(["temp-sync", "publish", "parent-sync"]);
    await expect(fs.readdir(queueDir)).resolves.toEqual(["job.json"]);
  });

  it.each([false, true])("does not publish or leak a temp file after temp sync failure (existing=%s)", async (existing) => {
    const { queueDir, paths, write } = await fixture(existing);
    const failure = Object.assign(new Error("enqueue temp sync failed"), { code: "EIO" });
    const events = observeWrite(paths.jsonPath, "temp-sync", failure);

    await expect(write()).rejects.toBe(failure);

    expect(events).toEqual(["temp-sync"]);
    await expect(fs.readdir(queueDir)).resolves.toEqual(existing ? ["job.json"] : []);
    if (existing) {
      await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toBe('{"generation":1}\n');
    }
  });

  it.each(["EIO", "EACCES"])("propagates parent open %s after publication", async (code) => {
    const { queueDir, paths, write } = await fixture();
    const failure = Object.assign(new Error("enqueue parent open failed"), { code });
    const events = observeWrite(paths.jsonPath, "parent-open", failure);

    await expect(write()).rejects.toBe(failure);

    expect(events).toEqual(["temp-sync", "publish"]);
    await expect(fs.readFile(paths.jsonPath, "utf8")).resolves.toBe('{\n  "generation": 2\n}');
    await expect(fs.readdir(queueDir)).resolves.toEqual(["job.json"]);
  });
});
