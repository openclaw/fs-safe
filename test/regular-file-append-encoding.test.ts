import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { appendRegularFile } from "../src/regular-file.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();

it.each([
  { kind: "text", content: "Ω", bytes: [0xa9, 0x03] },
  { kind: "bytes", content: Uint8Array.of(0xfe, 0x00), bytes: [0xfe, 0x00] },
])("accepts the utf-16le alias when appending $kind", async ({ content, bytes }) => {
  const filePath = path.join(await tempRoot("fs-safe-append-encoding-"), "log");
  await fs.writeFile(filePath, "#");

  await appendRegularFile({ filePath, content, encoding: "utf-16le", maxFileBytes: 2 });
  expect(await fs.readFile(filePath)).toEqual(Buffer.from("#"));

  await appendRegularFile({ filePath, content, encoding: "utf-16le", maxFileBytes: 3 });
  expect(await fs.readFile(filePath)).toEqual(Buffer.from([0x23, ...bytes]));
});
