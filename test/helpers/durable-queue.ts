import path from "node:path";
import {
  ensureJsonDurableQueueDirs,
  loadJsonDurableQueueEntry,
  resolveJsonDurableQueueEntryPaths,
  writeJsonDurableQueueEntry,
  type JsonDurableQueueEntryPaths,
} from "../../src/json-durable-queue.js";

export async function createQueue(root: string, id = "job") {
  const queueDir = path.join(root, "queue");
  const failedDir = path.join(root, "failed");
  await ensureJsonDurableQueueDirs({ queueDir, failedDir });
  const paths = resolveJsonDurableQueueEntryPaths(queueDir, id);
  return { root, queueDir, failedDir, paths };
}

export function writeGeneration(filePath: string, generation: number) {
  return writeJsonDurableQueueEntry({ filePath, entry: { generation }, tempPrefix: "queue" });
}

export function loadGeneration(paths: JsonDurableQueueEntryPaths) {
  return loadJsonDurableQueueEntry<{ generation: number }>({ paths, tempPrefix: "queue" });
}
