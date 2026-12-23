import fsSync from "node:fs";
import fs from "node:fs/promises";
import { vi } from "vitest";

export function mockDirectoryInode(directory: string, current: () => bigint) {
  function project(candidate: fsSync.PathLike, stat: fsSync.Stats | fsSync.BigIntStats) {
    if (String(candidate) !== directory) return stat;
    const ino = current();
    return Object.assign(Object.create(stat), { ino: typeof stat.ino === "bigint" ? ino : Number(ino) });
  }
  for (const method of ["statSync", "lstatSync"] as const) {
    const original = fsSync[method].bind(fsSync);
    vi.spyOn(fsSync, method).mockImplementation((...args) => project(args[0], original(...args)));
  }
  for (const method of ["stat", "lstat"] as const) {
    const original = fs[method].bind(fs);
    vi.spyOn(fs, method).mockImplementation(async (...args) => project(args[0], await original(...args)));
  }
}
