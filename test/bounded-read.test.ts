import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "./helpers/vitest.js";
import { expectFsSafeErrorSync } from "./helpers/security.js";
import * as advanced from "../src/advanced.js";
import {
  readFileDescriptorBounded,
  readFileDescriptorBoundedSync,
  readFileHandleBounded,
} from "../src/bounded-read.js";
import { normalizeMaxBytes } from "../src/byte-budget.js";
import { FsSafeError } from "../src/errors.js";
import { readJson, readJsonSync } from "../src/json.js";
import { root } from "../src/root.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";

const { tempRoot } = useTempDirs();

async function tempFile(content: string): Promise<string> {
  const dir = await tempRoot("fs-safe-bounded-read-");
  const filePath = path.join(dir, "input.txt");
  await fs.writeFile(filePath, content);
  return filePath;
}

afterEach(() => {
  vi.restoreAllMocks();
  __setFsSafeTestHooksForTest(undefined);
});

describe("bounded descriptor reads", () => {
  it("uses the first descriptor observation for size hints", async () => {
    await using handle = await fs.open(await tempFile("input"), "r");
    const stat = vi.spyOn(fsSync, "fstat");
    let observations = 0;
    const reader = {
      get fd() {
        if (++observations > 1) throw new Error("descriptor read twice");
        return handle.fd;
      },
      read: handle.read.bind(handle),
    };
    await expect(readFileHandleBounded(reader, 5)).resolves.toEqual(Buffer.from("input"));
    expect(observations).toBe(1);
    expect(stat.mock.calls.map(([fd]) => fd)).toEqual([handle.fd, handle.fd]);
  });

  it.each([0, 4, 128 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024])("reads a known regular file of %s bytes in one call", async (size) => {
    const filePath = await tempFile("x".repeat(size));
    await using handle = await fs.open(filePath, "r");
    const read = vi.spyOn(handle, "read");
    const result = await readFileHandleBounded(handle, size);
    expect(result.equals(Buffer.alloc(size, "x"))).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.at(2)).toBe(size + 1);
  });

  it.each([false, true])("continues after growth fills the first buffer (over limit: %s)", async (overLimit) => {
    const filePath = await tempFile("ab");
    await using handle = await fs.open(filePath, "r");
    const originalRead = handle.read.bind(handle);
    const read = vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
      fsSync.appendFileSync(filePath, overLimit ? "cdefgh" : "cd");
      return await originalRead(...args);
    });
    const pending = readFileHandleBounded(handle, 4);
    if (overLimit) await expect(pending).rejects.toMatchObject({ code: "too-large" });
    else await expect(pending).resolves.toEqual(Buffer.from("abcd"));
    expect(read.mock.calls[0]?.at(2)).toBe(3);
    expect(read.mock.calls.length).toBeGreaterThan(1);
  });

  it("keeps reading after short chunks from an unknown-size handle", async () => {
    const chunks = [Buffer.from("ab"), Buffer.from("cd"), Buffer.alloc(0)];
    const read = vi.fn(async (buffer: Buffer) => {
      const chunk = chunks.shift()!;
      chunk.copy(buffer);
      return { buffer, bytesRead: chunk.length };
    });
    await expect(readFileHandleBounded({ read } as never, 4)).resolves.toEqual(Buffer.from("abcd"));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("continues a short regular-file read before EOF (over limit: %s)", async (overLimit) => {
    const filePath = await tempFile("abcd");
    await using handle = await fs.open(filePath, "r");
    const originalRead = handle.read.bind(handle);
    const read = vi.spyOn(handle, "read").mockImplementationOnce((async (buffer, offset, _length, position) => {
      if (overLimit) fsSync.appendFileSync(filePath, "efgh");
      return await originalRead(buffer, offset, overLimit ? 4 : 1, position);
    }) as typeof handle.read);
    const pending = readFileHandleBounded(handle, 4);
    if (overLimit) await expect(pending).rejects.toMatchObject({ code: "too-large" });
    else await expect(pending).resolves.toEqual(Buffer.from("abcd"));
    expect(read.mock.calls.length).toBeGreaterThan(1);
  });

  it("retains a custom reader when its extra fd property cannot supply a size hint", async () => {
    const chunks = [Buffer.from("a"), Buffer.alloc(0)];
    const reader = {
      fd: -1,
      async read(buffer: Buffer) {
        const chunk = chunks.shift()!;
        chunk.copy(buffer);
        return { buffer, bytesRead: chunk.length };
      },
    };
    await expect(readFileHandleBounded(reader as never, 1)).resolves.toEqual(Buffer.from("a"));
  });

  it("rejects a non-finite stream byte cap instead of disabling the bound", () => {
    expect(() => normalizeMaxBytes(Number.NaN)).toThrow(RangeError);
    expect(() => normalizeMaxBytes(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });
  it("exports the descriptor and handle primitives from the advanced surface", () => {
    expect(advanced.readFileDescriptorBounded).toBe(readFileDescriptorBounded);
    expect(advanced.readFileDescriptorBoundedSync).toBe(readFileDescriptorBoundedSync);
    expect(advanced.readFileHandleBounded).toBe(readFileHandleBounded);
  });

  it("reads an exact-size file and leaves a sync descriptor open", async () => {
    const filePath = await tempFile("abcd");
    const fd = fsSync.openSync(filePath, "r");
    try {
      expect(readFileDescriptorBoundedSync(fd, 4).toString("utf8")).toBe("abcd");
      expect(fsSync.fstatSync(fd).isFile()).toBe(true);
    } finally {
      fsSync.closeSync(fd);
    }
  });

  it("consumes only maxBytes + 1 before rejecting a sync descriptor", async () => {
    const filePath = await tempFile("abcdef");
    const fd = fsSync.openSync(filePath, "r");
    try {
      expectFsSafeErrorSync(() => readFileDescriptorBoundedSync(fd, 2), "too-large");
      const next = Buffer.alloc(1);
      expect(fsSync.readSync(fd, next, 0, 1, null)).toBe(1);
      expect(next.toString("utf8")).toBe("d");
    } finally {
      fsSync.closeSync(fd);
    }
  });

  it("reads numeric descriptors asynchronously without taking ownership", async () => {
    const filePath = await tempFile("abcd");
    const fd = fsSync.openSync(filePath, "r");
    try {
      await expect(readFileDescriptorBounded(fd, 4)).resolves.toEqual(Buffer.from("abcd"));
      expect(fsSync.fstatSync(fd).isFile()).toBe(true);
    } finally {
      fsSync.closeSync(fd);
    }
  });

  it("rejects handle growth beyond the stat-time budget without buffering the file", async () => {
    const filePath = await tempFile("abcd");
    await using handle = await fs.open(filePath, "r");
    expect((await handle.stat()).size).toBe(4);
    await fs.appendFile(filePath, "efghijkl");
    await expect(readFileHandleBounded(handle, 4)).rejects.toMatchObject({
      constructor: FsSafeError,
      code: "too-large",
    });
  });

  it("keeps Root reads bounded when a file grows after the verified open", async () => {
    const filePath = await tempFile("abcd");
    const scoped = await root(path.dirname(filePath), { maxBytes: 4 });
    __setFsSafeTestHooksForTest({
      afterOpen(_openedPath, handle) {
        const originalRead = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
          fsSync.appendFileSync(filePath, "efghijkl");
          return await originalRead(...args);
        });
      },
    });

    await expect(scoped.read("input.txt")).rejects.toMatchObject({ code: "too-large" });
  });

  it("applies maxBytes to standalone async and sync JSON readers", async () => {
    const filePath = await tempFile(JSON.stringify({ value: "large" }));
    const asyncError = await readJson(filePath, { maxBytes: 4 }).catch((error) => error);
    expect(asyncError).toMatchObject({ reason: "read" });
    expect((asyncError as Error).cause).toMatchObject({ code: "too-large" });

    let syncError: unknown;
    try {
      readJsonSync(filePath, { maxBytes: 4 });
    } catch (error) {
      syncError = error;
    }
    expect(syncError).toMatchObject({ reason: "read" });
    expect((syncError as Error).cause).toMatchObject({ code: "too-large" });
  });

  it("supports zero-byte and explicitly unbounded reads", async () => {
    for (const [contents, maxBytes] of [["", 0], ["content", Infinity]] as const) {
      await using handle = await fs.open(await tempFile(contents), "r");
      await expect(readFileHandleBounded(handle, maxBytes)).resolves.toEqual(Buffer.from(contents));
    }
  });

  it("preserves an async descriptor read error and leaves the descriptor open", async () => {
    await using handle = await fs.open(await tempFile("input"), "r");
    const failure = Object.assign(new Error("read failed"), { code: "EIO" });
    vi.spyOn(fsSync, "read").mockImplementationOnce(((fd, buffer, _offset, _length, _position, callback) => {
      expect(fd).toBe(handle.fd);
      callback(failure, 0, buffer);
    }) as typeof fsSync.read);
    await expect(readFileDescriptorBounded(handle.fd, 5)).rejects.toBe(failure);
    expect(fsSync.fstatSync(handle.fd).isFile()).toBe(true);
  });

  it.each([-1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY])(
    "rejects invalid maxBytes value %s",
    async (maxBytes) => {
      const filePath = await tempFile("x");
      const fd = fsSync.openSync(filePath, "r");
      try {
        const stat = vi.spyOn(fsSync, "fstat");
        const read = vi.spyOn(fsSync, "read");
        expect(() => readFileDescriptorBoundedSync(fd, maxBytes)).toThrow(RangeError);
        await expect(readFileDescriptorBounded(fd, maxBytes)).rejects.toBeInstanceOf(RangeError);
        expect(stat).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
      } finally {
        fsSync.closeSync(fd);
      }
    },
  );
});
