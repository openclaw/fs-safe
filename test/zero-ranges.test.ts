import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyFileDescriptorSync, copyRootFileSync, sameFileContentsSync } from "../src/advanced.js";
import { sha256File, sha256FileSync } from "../src/durability.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __resetNativeLoaderForTest, __setNativeLoaderForTest } from "../src/native.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();
const native = loadTestNative("required-env");
const locked = { offset: 40, length: 8 };
const content = Buffer.alloc(100).map((_, index) => index + 1);
const zeroed = Buffer.from(content).fill(0, locked.offset, locked.offset + locked.length);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

afterEach(() => {
  vi.restoreAllMocks();
  __resetFsSafeNativeConfigForTest();
  __resetNativeLoaderForTest();
});

/** Windows refuses reads of a byte range another handle locks exclusively. */
function lockRange(fds: () => readonly number[]) {
  const readSync = fs.readSync;
  vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number,
    length: number, position: number | null) => {
    if (fds().includes(fd) && typeof position === "number" && position < locked.offset + locked.length &&
      position + length > locked.offset) {
      throw Object.assign(new Error("EBUSY: resource busy or locked, read"), { code: "EBUSY", syscall: "read" });
    }
    return readSync(fd, buffer, offset, length, position);
  }) as typeof fs.readSync);
}

async function file(name: string, bytes: Buffer = content) {
  const target = path.join(await tempRoot("fs-safe-zero-ranges-"), name);
  fs.writeFileSync(target, bytes);
  return target;
}

describe("zero ranges", () => {
  it("hashes ranges as zeros without reading them", async () => {
    const source = await file("source");
    const fd = fs.openSync(source, "r");
    try {
      lockRange(() => [fd]);
      expect(() => sha256FileSync(fd)).toThrow(expect.objectContaining({ code: "EBUSY" }));
      expect(sha256FileSync(fd, { zeroRanges: [locked] })).toEqual({ bytes: 100, digest: digest(zeroed) });
    } finally {
      fs.closeSync(fd);
    }
  });

  it("hashes asynchronously without native hashing, and stops zeros at EOF", async () => {
    // Native hashing reads every byte; with a binding present it must stay unused.
    const sha256 = vi.fn(() => { throw new Error("native hashing reads every byte"); });
    if (native) __setNativeLoaderForTest(() => ({ ...native, sha256File: sha256 }));
    configureFsSafeNative({ mode: native ? "require" : "off" });
    expect(await sha256File(await file("source"), { zeroRanges: [locked] }))
      .toEqual({ bytes: 100, digest: digest(zeroed) });
    const short = content.subarray(0, locked.offset + 3);
    expect(await sha256File(await file("short", short), { zeroRanges: [locked] }))
      .toEqual({ bytes: short.length, digest: digest(zeroed.subarray(0, short.length)) });
    expect(sha256).not.toHaveBeenCalled();
  });

  it("compares ranges as zeros but still requires equal extents", async () => {
    const altered = Buffer.from(content).fill(0xff, locked.offset, locked.offset + locked.length);
    const fds = [fs.openSync(await file("left"), "r"), fs.openSync(await file("right", altered), "r")] as const;
    const short = fs.openSync(await file("short", content.subarray(0, locked.offset + 3)), "r");
    try {
      lockRange(() => [...fds, short]);
      expect(sameFileContentsSync(...fds, { zeroRanges: [locked] })).toBe(true);
      expect(sameFileContentsSync(fds[0], short, { zeroRanges: [locked] })).toBe(false);
      expect(() => sameFileContentsSync(...fds)).toThrow(expect.objectContaining({ code: "EBUSY" }));
    } finally {
      for (const fd of [...fds, short]) fs.closeSync(fd);
    }
  });

  it("never probes locked bytes even when EOF falls inside a range", async () => {
    configureFsSafeNative({ mode: "off" });
    const source = await file("short", content.subarray(0, locked.offset + 3));
    const fd = fs.openSync(source, "r");
    try {
      lockRange(() => [fd]);
      expect(sha256FileSync(fd, { zeroRanges: [locked] }))
        .toEqual({ bytes: locked.offset + 3, digest: digest(zeroed.subarray(0, locked.offset + 3)) });
      expect(sameFileContentsSync(fd, fd, { zeroRanges: [locked] })).toBe(true);
      expect(sameFileContentsSync(fd, fd, { zeroRanges: [locked], maxBytes: locked.offset + 3 })).toBe(true);
      const target = fs.openSync(await file("target", Buffer.alloc(0)), "w+");
      try {
        expect(copyFileDescriptorSync(fd, target, { zeroRanges: [locked] })).toBe(locked.offset + 3);
      } finally { fs.closeSync(target); }
    } finally { fs.closeSync(fd); }
    const handle = await fs.promises.open(source, "r");
    try {
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation((async (...args: [Buffer, number, number, number]) => {
        if (args[3] + args[2] > locked.offset) throw Object.assign(new Error("locked read"), { code: "EBUSY" });
        return read(...args);
      }) as typeof handle.read);
      await expect(sha256File(handle, { zeroRanges: [locked] }))
        .resolves.toEqual({ bytes: locked.offset + 3, digest: digest(zeroed.subarray(0, locked.offset + 3)) });
    } finally { await handle.close(); }
  });

  it("copies ranges as zeros without reading them", async () => {
    configureFsSafeNative({ mode: "off" });
    const source = await file("source");
    const targetRoot = path.join(path.dirname(source), "target");
    fs.mkdirSync(targetRoot);
    const opened = vi.spyOn(fs, "openSync");
    lockRange(() => opened.mock.results.flatMap((result) => result.type === "return" ? [result.value] : []));
    using copied = copyRootFileSync({
      source: { rootPath: path.dirname(source), absolutePath: source },
      destination: { rootPath: targetRoot, absolutePath: path.join(targetRoot, "copy") },
      zeroRanges: [locked],
    });
    vi.restoreAllMocks();
    expect(fs.readFileSync(copied.path)).toEqual(zeroed);
  });


  it("rejects a source truncated while a substituted chunk is copied", async () => {
    const source = fs.openSync(await file("source"), "r+");
    const target = fs.openSync(await file("target", Buffer.alloc(0)), "w+");
    try {
      expect(() => copyFileDescriptorSync(source, target, {
        zeroRanges: [{ offset: 0, length: 100 }],
        onChunk: () => fs.ftruncateSync(source, 0),
      })).toThrow(expect.objectContaining({ code: "path-mismatch" }));
    } finally {
      fs.closeSync(source);
      fs.closeSync(target);
    }
  });

  it.each(["sync", "async"])("rejects truncation before a %s hash skips a range", async (mode) => {
    configureFsSafeNative({ mode: "off" });
    const source = await file("source");
    const handle = await fs.promises.open(source, "r+");
    try {
      if (mode === "sync") {
        const read = fs.readSync;
        vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
          const count = Reflect.apply(read, fs, args);
          fs.ftruncateSync(handle.fd, locked.offset);
          return count;
        }) as typeof fs.readSync);
        expect(() => sha256FileSync(handle.fd, { zeroRanges: [locked] }))
          .toThrow(expect.objectContaining({ code: "path-mismatch" }));
      } else {
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation((async (...args: Parameters<typeof handle.read>) => {
          const result = await Reflect.apply(read, handle, args);
          fs.ftruncateSync(handle.fd, locked.offset);
          return result;
        }) as typeof handle.read);
        await expect(sha256File(handle, { zeroRanges: [locked] }))
          .rejects.toMatchObject({ code: "path-mismatch" });
      }
    } finally { await handle.close(); }
  });

  it("yields and observes cancellation while hashing substituted zeros", async () => {
    const source = await file("source", Buffer.alloc(1024 * 1024));
    const handle = await fs.promises.open(source, "r");
    const controller = new AbortController();
    const reason = new Error("stop zero hashing");
    const read = vi.spyOn(handle, "read");
    const timer = setImmediate(() => controller.abort(reason));
    try {
      await expect(sha256File(handle, {
        zeroRanges: [{ offset: 0, length: 1024 * 1024 }], signal: controller.signal,
      })).rejects.toBe(reason);
      expect(read).not.toHaveBeenCalled();
    } finally { clearImmediate(timer); await handle.close(); }
  });

  it.each([
    [{ offset: -1, length: 1 }],
    [{ offset: 0, length: 0 }],
    [{ offset: 1.5, length: 1 }],
    [{ offset: Number.MAX_SAFE_INTEGER, length: 1 }],
  ])("rejects invalid range %o before reading", async (range) => {
    const source = await file("source");
    const open = vi.spyOn(fs, "openSync");
    expect(() => sha256FileSync(source, { zeroRanges: [range] })).toThrow(RangeError);
    expect(open).not.toHaveBeenCalled();
  });
});
