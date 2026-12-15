import fsSync from "node:fs";
import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { ensureDurableDirectory, syncDirectory, syncDirectorySync } from "../src/directory-durability.js";
import { itPosix, useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => vi.restoreAllMocks());

it.each([null, undefined])("preserves a nullish failure during directory lookup and open (%s)", async failure => {
  const directory = await tempRoot("fs-safe-directory-open-");
  vi.spyOn(fsSync, "lstatSync").mockImplementationOnce(() => { throw failure; });
  await expect(ensureDurableDirectory({ directoryPath: directory })).rejects.toBe(failure);

  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.spyOn(fs, "open").mockRejectedValueOnce(failure);
  vi.spyOn(fsSync, "openSync").mockImplementationOnce(() => { throw failure; });
  await expect(syncDirectory(directory)).rejects.toBe(failure);
  await expect(Promise.resolve().then(() => syncDirectorySync(directory))).rejects.toBe(failure);
});

// Exercise Windows classification with a host that can open a real directory.
itPosix.each([null, undefined])("preserves a nullish failure from directory sync (%s)", async failure => {
  const directory = await tempRoot("fs-safe-directory-sync-");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    vi.spyOn(handle, "sync").mockRejectedValueOnce(failure);
    return handle;
  });
  vi.spyOn(fsSync, "fsyncSync").mockImplementationOnce(() => { throw failure; });
  await expect(syncDirectory(directory)).rejects.toBe(failure);
  await expect(Promise.resolve().then(() => syncDirectorySync(directory))).rejects.toBe(failure);
});
