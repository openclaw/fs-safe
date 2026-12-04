import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyFileDescriptorSync, copyRootFileSync, sameFileContentsSync } from "../src/advanced.js";
import { sha256File, sha256FileSync } from "../src/durability.js";
import { normalizeZeroRanges } from "../src/zero-ranges.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();
afterEach(() => vi.restoreAllMocks());

describe("zero range validation", () => {
  it.each([
    { offset: -1, length: 1 },
    { offset: 0.5, length: 1 },
    { offset: Infinity, length: 1 },
    { offset: NaN, length: 1 },
    { offset: 0, length: 0 },
    { offset: 0, length: -1 },
    { offset: 0, length: 0.5 },
    { offset: 0, length: Infinity },
    { offset: 0, length: NaN },
    { offset: Number.MAX_SAFE_INTEGER, length: 1 },
    { offset: 0, length: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects %o in every public operation before I/O", async (range) => {
    const stat = vi.spyOn(fs, "fstatSync");
    const lstat = vi.spyOn(fs, "lstatSync");
    const open = vi.spyOn(fs, "openSync");
    const options = { zeroRanges: [range] };
    expect(() => sha256FileSync("missing", options)).toThrow(RangeError);
    await expect(sha256File("missing", options)).rejects.toBeInstanceOf(RangeError);
    expect(() => sameFileContentsSync(-1, -1, options)).toThrow(RangeError);
    expect(() => copyFileDescriptorSync(-1, -1, options)).toThrow(RangeError);
    expect(() => copyRootFileSync({
      source: { rootPath: "missing", absolutePath: "missing/source" },
      destination: { rootPath: "missing", absolutePath: "missing/target" },
      ...options,
    })).toThrow(RangeError);
    expect(stat).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("snapshots, sorts, and merges adjacent and overlapping ranges", () => {
    const ranges = Object.freeze([
      Object.freeze({ offset: 6, length: 2 }),
      Object.freeze({ offset: 1, length: 3 }),
      Object.freeze({ offset: 3, length: 3 }),
      Object.freeze({ offset: 20, length: 1 }),
    ]);
    expect(normalizeZeroRanges(ranges)).toEqual([{ offset: 1, length: 7 }, { offset: 20, length: 1 }]);
    expect(ranges[0]).toEqual({ offset: 6, length: 2 });
    expect(normalizeZeroRanges([{ offset: 0, length: Number.MAX_SAFE_INTEGER }]))
      .toEqual([{ offset: 0, length: Number.MAX_SAFE_INTEGER }]);
  });

  it.each([null, {}, [null], new Array(1)].map((ranges) => ({ ranges })))("rejects malformed ranges $ranges", ({ ranges }) => {
    expect(() => normalizeZeroRanges(ranges as never)).toThrow(TypeError);
  });
});

describe("substituted extents", () => {
  it.each([
    { name: "empty file", bytes: "", ranges: [{ offset: 0, length: 10 }], expected: "" },
    { name: "offset zero", bytes: "abcde", ranges: [{ offset: 0, length: 2 }], expected: "\0\0cde" },
    { name: "past EOF", bytes: "abcde", ranges: [{ offset: 20, length: 10 }], expected: "abcde" },
    { name: "exact EOF", bytes: "abcde", ranges: [{ offset: 5, length: 10 }], expected: "abcde" },
    { name: "crossing EOF", bytes: "abcde", ranges: [{ offset: 3, length: 10 }], expected: "abc\0\0" },
    { name: "merged ranges", bytes: "abcdefghij", ranges: [
      { offset: 4, length: 2 }, { offset: 0, length: 3 }, { offset: 2, length: 2 },
    ], expected: "\0\0\0\0\0\0ghij" },
    { name: "empty ranges", bytes: "abcde", ranges: [], expected: "abcde" },
  ])("handles $name across hashes, comparison, and copies", async ({ bytes, ranges, expected }) => {
    const root = await tempRoot("fs-safe-zero-edges-");
    const sourcePath = path.join(root, "source");
    const targetPath = path.join(root, "target");
    const sourceBytes = Buffer.from(bytes);
    const expectedBytes = Buffer.from(expected);
    fs.writeFileSync(sourcePath, sourceBytes);
    fs.writeFileSync(targetPath, expectedBytes);
    const source = fs.openSync(sourcePath, "r");
    const target = fs.openSync(targetPath, "r+");
    const options = { zeroRanges: ranges, maxBytes: sourceBytes.length };
    const hash = { bytes: sourceBytes.length, digest: createHash("sha256").update(expectedBytes).digest("hex") };
    try {
      expect(sha256FileSync(source, options)).toEqual(hash);
      expect(await sha256File(sourcePath, options)).toEqual(hash);
      expect(sameFileContentsSync(source, target, options)).toBe(true);
      fs.ftruncateSync(target, 0);
      const chunks: Buffer[] = [];
      expect(copyFileDescriptorSync(source, target, { ...options, onChunk: (chunk) => { chunks.push(Buffer.from(chunk)); } }))
        .toBe(sourceBytes.length);
      expect(Buffer.concat(chunks)).toEqual(expectedBytes);
      expect(fs.readFileSync(targetPath)).toEqual(expectedBytes);
      using copy = copyRootFileSync({
        source: { rootPath: root, absolutePath: sourcePath },
        destination: { rootPath: root, absolutePath: path.join(root, "copy") },
        ...options,
      });
      expect(copy.bytes).toBe(sourceBytes.length);
      expect(fs.readFileSync(copy.path)).toEqual(expectedBytes);
      if (ranges.length > 0) expect(copy.method).toBe("copy");
    } finally {
      fs.closeSync(source);
      fs.closeSync(target);
    }
  });

  it.each([0, 2, 5])("does not equate different extents ending at %i in a range", async (size) => {
    const root = await tempRoot("fs-safe-zero-extents-");
    const leftPath = path.join(root, "left");
    const rightPath = path.join(root, "right");
    fs.writeFileSync(leftPath, Buffer.alloc(size));
    fs.writeFileSync(rightPath, Buffer.alloc(size + 1));
    const left = fs.openSync(leftPath, "r");
    const right = fs.openSync(rightPath, "r");
    try {
      expect(sameFileContentsSync(left, right, { zeroRanges: [{ offset: 0, length: 10 }] })).toBe(false);
      expect(sameFileContentsSync(right, left, { zeroRanges: [{ offset: 0, length: 10 }] })).toBe(false);
    } finally { fs.closeSync(left); fs.closeSync(right); }
  });

  it("rejects changed comparison extents before synthesizing equality", async () => {
    const root = await tempRoot("fs-safe-zero-shrink-");
    const sourcePath = path.join(root, "source");
    fs.writeFileSync(sourcePath, "abcdefghij");
    const fd = fs.openSync(sourcePath, "r+");
    const read = fs.readSync;
    vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const count = Reflect.apply(read, fs, args);
      fs.ftruncateSync(fd, 3);
      return count;
    }) as typeof fs.readSync);
    try {
      expect(() => sameFileContentsSync(fd, fd, { zeroRanges: [{ offset: 3, length: 7 }] }))
        .toThrow(expect.objectContaining({ code: "path-mismatch" }));
    } finally { fs.closeSync(fd); }
  });
});
