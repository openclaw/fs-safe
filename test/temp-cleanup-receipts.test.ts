import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { __cleanupRegisteredTempPathForTest, registerTempPathForExit } from "../src/temp-cleanup.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();

async function cleanupEntry() {
  const root = await tempRoot("fs-safe-temp-cleanup-");
  return { root, entry: path.join(root, "entry") };
}

it.each([false, true])("does not adopt a preexisting entry without a receipt (directory=%s)", async directory => {
  const { root, entry } = await cleanupEntry();
  if (directory) await fs.mkdir(entry);
  const payload = directory ? path.join(entry, "payload") : entry;
  await fs.writeFile(payload, "unrelated");
  const unregister = registerTempPathForExit(entry, { recursive: directory, singleLinkFile: !directory });
  try {
    __cleanupRegisteredTempPathForTest(entry);
    expect(await fs.readFile(payload, "utf8")).toBe("unrelated");
    expect(await fs.readdir(root)).toEqual(["entry"]);
  } finally {
    unregister();
  }
});

it("cleans a pending registration after receiving its admitted descriptor receipt", async () => {
  const { root, entry } = await cleanupEntry();
  const unregister = registerTempPathForExit(entry, { singleLinkFile: true });
  try {
    const handle = await fs.open(entry, "wx", 0o600);
    try {
      unregister.setIdentity(await handle.stat({ bigint: true }));
      await handle.writeFile("owned");
    } finally {
      await handle.close();
    }
    __cleanupRegisteredTempPathForTest(entry);
    await expect(fs.lstat(entry)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(root)).toEqual([]);
  } finally {
    unregister();
  }
});

it("does not revive an unregistered entry when a later receipt arrives", async () => {
  const { entry } = await cleanupEntry();
  await fs.writeFile(entry, "successor");
  const unregister = registerTempPathForExit(entry);
  unregister();
  unregister.setIdentity(await fs.lstat(entry, { bigint: true }));
  __cleanupRegisteredTempPathForTest(entry);
  expect(await fs.readFile(entry, "utf8")).toBe("successor");
});

it.each([false, true])("preserves a replacement after a missing cleanup observation (directory=%s)", async (directory) => {
  const { root, entry: tempPath } = await cleanupEntry();
  const displaced = path.join(root, "original");
  const write = (target: string, content: string) => {
    if (directory) fsSync.mkdirSync(target);
    fsSync.writeFileSync(directory ? path.join(target, "payload") : target, content);
  };
  write(tempPath, "owned");
  const identity = fsSync.lstatSync(tempPath, { bigint: true });
  const unregister = registerTempPathForExit(tempPath, { recursive: directory, identity });
  const lstat = vi.spyOn(fsSync, "lstatSync").mockImplementationOnce(() => {
    fsSync.renameSync(tempPath, displaced);
    // Model a new entry arriving just after the kernel observed the old name absent.
    write(tempPath, "replacement");
    throw Object.assign(new Error("path disappeared"), { code: "ENOENT" });
  });
  try {
    __cleanupRegisteredTempPathForTest(tempPath);
    expect(fsSync.readFileSync(directory ? path.join(tempPath, "payload") : tempPath, "utf8"))
      .toBe("replacement");
    expect(fsSync.readFileSync(directory ? path.join(displaced, "payload") : displaced, "utf8"))
      .toBe("owned");
  } finally {
    lstat.mockRestore();
    unregister();
  }
});
