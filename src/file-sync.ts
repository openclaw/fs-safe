import { getNativeBinding } from "./native.js";
import type { NativeBinding } from "./native-binding.js";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";

export function darwinFlush() {
  if (process.platform !== "darwin") return;
  try {
    const binding = getNativeBinding("flushDarwin", "flushDarwinSync");
    if (binding) return { async: binding.flushDarwin, sync: binding.flushDarwinSync };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "helper-unavailable") throw error;
  }
}

export async function syncPublicationParent(parent: number, file: number, flush: NativeBinding["flushDarwin"]) {
  if (!flush) return syncFileBestEffort(parent);
  try {
    if (await flush(parent, true)) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EPERM") throw error;
  }
  await syncFileBestEffort(file, flush, true);
}

export function syncFile(handle: Pick<FileHandle, "sync"> | number): Promise<void> {
  return typeof handle === "number"
    ? new Promise((resolve, reject) => fs.fsync(handle, error => error ? reject(error) : resolve()))
    : handle.sync();
}

export async function syncFileBestEffort(
  handle: Pick<FileHandle, "sync"> | number, flush?: NativeBinding["flushDarwin"], full = false,
): Promise<void> {
  try {
    if (flush && typeof handle === "number") await flush(handle, full);
    else await syncFile(handle);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EPERM") throw error;
  }
}

export function syncFileBestEffortSync(
  fd: number,
  fsModule: Pick<typeof fs, "fsyncSync"> = fs,
): void {
  try {
    fsModule.fsyncSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EPERM") throw error;
  }
}
