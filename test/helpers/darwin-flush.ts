import fs from "node:fs";
import { vi } from "vitest";
import { getNativeBinding } from "../../src/native.js";

export function routeDarwinFlushToNode() {
  const binding = process.platform === "darwin" ? getNativeBinding() : undefined;
  if (binding?.flushDarwinSync) vi.spyOn(binding, "flushDarwinSync").mockImplementation(fd => {
    fs.fsyncSync(fd);
    return true;
  });
  if (binding?.flushDarwin) vi.spyOn(binding, "flushDarwin").mockImplementation(fd =>
    new Promise<boolean>((resolve, reject) => fs.fsync(fd, error => error ? reject(error) : resolve(true))));
}
