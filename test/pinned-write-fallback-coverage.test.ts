import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, vi } from "vitest";
import { expectFsSafeError } from "./helpers/security.js";
import { itPosix, itWin32, useTempDirs } from "./helpers/vitest.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { runPinnedWriteHelper } from "../src/pinned-write.js";

const { tempRoot } = useTempDirs();
afterEach(() => {
  vi.restoreAllMocks();
  __resetFsSafeNativeConfigForTest();
});

const writeOptions = { mkdir: true, mode: 0o600 };
const createdFile = {
  ...writeOptions,
  basename: "created.txt",
  input: { kind: "buffer", data: "created", encoding: "utf8" },
} as const;

async function expectCreated(rootPath: string, relativeParentPath: string, overwrite: boolean) {
  await expect(runPinnedWriteHelper({ ...createdFile, rootPath, relativeParentPath, overwrite }))
    .resolves.toMatchObject({ dev: expect.any(BigInt), ino: expect.any(BigInt) });
  await expect(fs.readFile(path.join(rootPath, relativeParentPath, "created.txt"), "utf8"))
    .resolves.toBe("created");
}

describe("pinned write fallback coverage", () => {
  itPosix("writes buffers, creates only when missing, streams, and enforces limits when native mode is off", async () => {
    configureFsSafeNative({ mode: "off" });
    const rootPath = await tempRoot("fs-safe-pinned-write-fallback-");
    const nested = { rootPath, relativeParentPath: "nested", ...writeOptions };
    const target = { ...createdFile, rootPath, relativeParentPath: "nested", overwrite: false };
    const created = await runPinnedWriteHelper(target);
    expect(created.ino).toBeGreaterThan(0);
    await expect(fs.readFile(path.join(rootPath, "nested", "created.txt"), "utf8")).resolves.toBe("created");
    await expect(runPinnedWriteHelper({ ...target, input: { kind: "buffer", data: "again" } }))
      .rejects.toMatchObject({ code: "EEXIST" });

    const realOpen = fs.open;
    let shortenedWrites = 0;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if ((Number(args[1]) & fsConstants.O_WRONLY) !== 0) {
        const realWrite = handle.write.bind(handle);
        vi.spyOn(handle, "write").mockImplementation((async (
          buffer: Buffer,
          offset = 0,
          length = buffer.byteLength - offset,
          position?: number | null,
        ) => {
          const partialLength = Math.max(1, Math.ceil(length / 2));
          if (partialLength < length) shortenedWrites += 1;
          const result = await realWrite(buffer, offset, partialLength, position);
          return { bytesWritten: result.bytesWritten, buffer };
        }) as typeof handle.write);
      }
      return handle;
    });

    const streamed = await runPinnedWriteHelper({
      ...nested, basename: "streamed.txt", overwrite: true, maxBytes: 16,
      input: { kind: "stream", stream: Readable.from(["stream", "ed"]) },
    });
    expect(streamed.dev).toBeGreaterThan(0);
    expect(shortenedWrites).toBeGreaterThan(0);
    await expect(fs.readFile(path.join(rootPath, "nested", "streamed.txt"), "utf8")).resolves.toBe("streamed");
    await expectFsSafeError(runPinnedWriteHelper({
      ...nested, basename: "too-large.txt", overwrite: true, maxBytes: 2,
      input: { kind: "buffer", data: Buffer.from("large") },
    }), "too-large");
    await expect(fs.stat(path.join(rootPath, "nested", "too-large.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  itPosix("uses the guarded fallback when native mode is off", async () => {
    configureFsSafeNative({ mode: "off" });
    await expectCreated(await tempRoot("fs-safe-pinned-write-fallback-"), "", true);
  });

  itWin32("falls back on windows", async () => {
    await expectCreated(await tempRoot("fs-safe-pinned-write-fallback-"), "nested", false);
  });
});

describe("pinned write fsync compatibility", () => {
  itPosix("treats EPERM from fallback file sync as best effort", async () => {
    configureFsSafeNative({ mode: "off" });
    const root = await tempRoot("fs-safe-pinned-write-fsync-eperm-");
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      vi.spyOn(handle, "sync").mockRejectedValueOnce(
        Object.assign(new Error("operation not permitted"), { code: "EPERM" }),
      );
      return handle;
    });

    await expectCreated(root, "", true);
  });
});
