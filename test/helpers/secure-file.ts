import fs from "node:fs/promises";
import { vi } from "vitest";

export function onNextOpen(callback: (handle: fs.FileHandle) => void | Promise<void>) {
  const realOpen = fs.open.bind(fs);
  return vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await realOpen(...args);
    await callback(handle);
    return handle;
  });
}
