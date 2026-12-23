import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const mutation = vi.hoisted(() => ({
  removeFileLockSyncRootFile: vi.fn(),
}));

vi.mock("../src/file-lock-sync-root-mutation.js", () => ({
  removeFileLockSyncRootFile: mutation.removeFileLockSyncRootFile,
}));

import { cleanupCreatedRootSyncLock } from "../src/file-lock-sync-root-acquire.js";

const lockRootPath = Object.freeze({}) as never;
const receipt = Object.freeze({}) as never;
const timer = Object.freeze({}) as unknown as NodeJS.Timeout;

afterEach(() => {
  mutation.removeFileLockSyncRootFile.mockReset();
  vi.restoreAllMocks();
});

describe("synchronous Root unpublished-lock cleanup", () => {
  for (const [name, failure] of [
    ["an Error", new Error("timer cleanup failed")],
    ["undefined", undefined],
  ] as const) {
    function cleanup(fd: number) {
      const close = vi.spyOn(fs, "closeSync").mockImplementation(() => undefined);
      const clear = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => { throw failure; });
      try {
        cleanupCreatedRootSyncLock(lockRootPath, fd, receipt, timer);
      } catch (error) {
        expect(clear).toHaveBeenCalledExactlyOnceWith(timer);
        expect(close).toHaveBeenCalledExactlyOnceWith(fd);
        expect(mutation.removeFileLockSyncRootFile).toHaveBeenCalledExactlyOnceWith(lockRootPath, receipt);
        return error;
      }
      throw new Error("expected timer cleanup to throw");
    }

    it(`finishes file cleanup and preserves a timer throwing ${name}`, () => {
      mutation.removeFileLockSyncRootFile.mockReturnValue(true);
      expect(cleanup(41)).toBe(failure);
    });

    it(`preserves paired file cleanup failure after a timer throws ${name}`, () => {
      const fileFailure = new Error("file cleanup failed");
      mutation.removeFileLockSyncRootFile.mockImplementation(() => { throw fileFailure; });
      const thrown = cleanup(42) as SuppressedError;
      expect(thrown).toMatchObject({ name: "SuppressedError" });
      expect(Object.hasOwn(thrown, "error")).toBe(true);
      expect(thrown.error).toBe(failure);
      expect(Object.hasOwn(thrown, "suppressed")).toBe(true);
      expect(thrown.suppressed).toBe(fileFailure);
    });
  }
});
