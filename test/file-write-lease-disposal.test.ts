import assert from "node:assert/strict";
import { closeSync, fstatSync, openSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { FsSafeError } from "../src/errors.js";
import { type FileWriteLease, tryAcquireWriteLease } from "../src/file-lock.js";
import { __resetFsSafeNativeConfigForTest, configureFsSafeNative } from "../src/native-config.js";
import { __resetNativeLoaderForTest, __setNativeLoaderForTest, type NativeBinding } from "../src/native.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  __resetNativeLoaderForTest();
  __resetFsSafeNativeConfigForTest();
});

it.each(["release", "dispose"] as const)("consumes the lease when %s encounters an unlock error", first => {
  const fd = openSync(new URL(import.meta.url), "r");
  try {
    const initial = fstatSync(fd, { bigint: true });
    const cause = new Error("unlock failed");
    let lease: FileWriteLease | null = null;
    const held = vi.fn(() => true);
    const seenDuringUnlock: boolean[] = [];
    const unlock = vi.fn(() => {
      seenDuringUnlock.push(lease!.isHeld());
      throw cause;
    });
    const closeOwnedFd = vi.fn();
    Object.defineProperty(process, "platform", { value: "linux" });
    configureFsSafeNative({ mode: "auto" });
    __setNativeLoaderForTest(() => ({
      closeOwnedFd,
      tryAcquireWriteLease: () => true,
      isFileWriteLeaseHeld: held,
      releaseFileWriteLease: unlock,
    }) as NativeBinding);

    lease = tryAcquireWriteLease(fd);
    assert.ok(lease);
    expect(lease.isHeld()).toBe(true);
    const release = first === "release" ? lease.release : lease[Symbol.dispose];
    assert.throws(release, error => error instanceof FsSafeError && error.code === "helper-failed" && error.cause === cause);
    expect(seenDuringUnlock).toEqual([false]);
    expect(lease.isHeld()).toBe(false);
    lease.release();
    lease[Symbol.dispose]();
    expect(unlock).toHaveBeenCalledExactlyOnceWith(fd);
    expect(held).toHaveBeenCalledExactlyOnceWith(fd);
    expect(closeOwnedFd).not.toHaveBeenCalled();
    const final = fstatSync(fd, { bigint: true });
    expect([final.dev, final.ino]).toEqual([initial.dev, initial.ino]);
  } finally {
    closeSync(fd);
  }
});
