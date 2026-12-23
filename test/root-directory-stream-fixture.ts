import type { Dir } from "node:fs";
import fs from "node:fs/promises";
import { vi } from "vitest";

export function onDirectoryOpen(inspect: (handle: Dir) => void) {
  const opendir = fs.opendir.bind(fs);
  vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
    const handle = await opendir(...args);
    inspect(handle);
    return handle;
  });
}

export function observeStreams() {
  const calls = { read: 0, close: 0 };
  onDirectoryOpen(handle => {
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(async () => {
      calls.read += 1;
      return await read();
    });
    const close = handle.close.bind(handle);
    vi.spyOn(handle, "close").mockImplementation(async () => {
      calls.close += 1;
      await close();
    });
  });
  return calls;
}

export function observeClose(handle: Dir, closed: () => void) {
  const close = handle.close.bind(handle);
  vi.spyOn(handle, "close").mockImplementation(async () => {
    await close();
    closed();
  });
}

export function failDirectoryClose(handle: Dir, failure: Error, attempted: () => void) {
  const close = handle.close.bind(handle);
  vi.spyOn(handle, "close").mockImplementation(async () => {
    attempted();
    await close();
    throw failure;
  });
}

export const walkOrders = [
  { name: "sorted snapshot", options: { order: "sorted" } },
  { name: "sorted batches", options: { order: "sorted", maxEntries: 16 } },
  { name: "filesystem", options: { order: "filesystem" } },
] as const;
