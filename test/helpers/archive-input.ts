import fs from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";

export async function writeArchive(root: string, filename: string, bytes: Buffer) {
  const archivePath = path.join(root, filename);
  const destDir = path.join(root, "out");
  await fs.writeFile(archivePath, bytes);
  await fs.mkdir(destDir);
  return { archivePath, destDir };
}

export async function archiveWithSentinel(root: string, filename: string, bytes: Buffer) {
  const input = await writeArchive(root, filename, bytes);
  await fs.writeFile(path.join(input.destDir, "sentinel"), "unchanged");
  return input;
}

export async function expectUnpublished(destDir: string) {
  expect(await fs.readdir(destDir)).toEqual(["sentinel"]);
  expect(await fs.readFile(path.join(destDir, "sentinel"), "utf8")).toBe("unchanged");
}
