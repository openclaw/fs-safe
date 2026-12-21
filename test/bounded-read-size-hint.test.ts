import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileHandleBoundedWithSize } from "../src/bounded-read.js";
import { readRegularFile } from "../src/regular-file.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => vi.restoreAllMocks());

async function fixture(contents: string) {
  const file = path.join(await tempRoot("fs-safe-read-size-"), "input");
  await fs.writeFile(file, contents);
  return file;
}

describe("admitted bounded-read size hint", () => {
  it.each([0, 2, 6, Number.MAX_SAFE_INTEGER])("reads through an outdated %s-byte hint", async (initialSize) => {
    const filePath = await fixture("abcdef");
    await using handle = await fs.open(filePath, "r");
    expect(await readFileHandleBoundedWithSize(handle, 6, initialSize)).toEqual(Buffer.from("abcdef"));
  });

  it.each([2, 4, 8])("enforces the byte cap after growth from a %s-byte hint", async (initialSize) => {
    const filePath = await fixture("abcdefgh");
    await using handle = await fs.open(filePath, "r");
    await expect(readFileHandleBoundedWithSize(handle, 6, initialSize)).rejects.toMatchObject({ code: "too-large" });
    const next = Buffer.alloc(1);
    expect(fsSync.readSync(handle.fd, next, 0, 1, null)).toBe(1);
    expect(next.toString()).toBe("h");
  });

  it("reuses the opened regular file size for the initial read", async () => {
    const filePath = await fixture("abcd");
    const stat = vi.spyOn(fsSync, "fstat");

    const { buffer } = await readRegularFile({ filePath, maxBytes: 4 });

    expect(buffer).toEqual(Buffer.from("abcd"));
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it("retains the fresh size observation after the read", async () => {
    const filePath = await fixture("abcd");
    await using handle = await fs.open(filePath, "r");
    const stat = vi.spyOn(fsSync, "fstat");
    expect(await readFileHandleBoundedWithSize(handle, 4, 4)).toEqual(Buffer.from("abcd"));
    expect(stat).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenCalledWith(handle.fd, expect.any(Function));
  });
});
