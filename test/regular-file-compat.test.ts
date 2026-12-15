import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FsSafeError } from "../src/errors.js";
import { appendRegularFile, appendRegularFileSync, readRegularFile, readRegularFileSync } from "../src/regular-file.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();

describe("regular-file overflow compatibility", () => {
  it("preserves the pre-0.4.2 async overflow message with a structured code", async () => {
    const root = await tempRoot("fs-safe-regular-compat-");
    const filePath = path.join(root, "input.txt");
    await fs.writeFile(filePath, "abc", "utf8");

    await expect(readRegularFile({ filePath, maxBytes: 2 })).rejects.toMatchObject({
      code: "too-large",
      message: `File exceeds 2 bytes: ${filePath}`,
      constructor: FsSafeError,
    });
  });

  it("preserves the pre-0.4.2 sync overflow message with a structured code", async () => {
    const root = await tempRoot("fs-safe-regular-compat-");
    const filePath = path.join(root, "input.txt");
    await fs.writeFile(filePath, "abc", "utf8");

    expect(() => readRegularFileSync({ filePath, maxBytes: 2 })).toThrow(
      expect.objectContaining({
        code: "too-large",
        message: `File exceeds 2 bytes: ${filePath}`,
        constructor: FsSafeError,
      }),
    );
  });
});

describe("regular-file encoded append budgets", () => {
  it("rejects invalid content before creating an append target", async () => {
    const filePath = path.join(await tempRoot("fs-safe-invalid-append-"), "new");
    for (const options of [{ filePath }, { filePath, content: undefined }, { filePath, content: {} }]) {
      await expect(appendRegularFile(options as Parameters<typeof appendRegularFile>[0])).rejects.toThrow(TypeError);
      await expect(fs.stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("only reads the preview size for a validated capped append", async () => {
    const filePath = path.join(await tempRoot("fs-safe-append-preview-"), "log");
    await fs.writeFile(filePath, "");
    const lstat = fsSync.lstatSync.bind(fsSync);
    let preview = true, reads = 0;
    const spy = vi.spyOn(fsSync, "lstatSync").mockImplementation((name, options) => {
      const stat = lstat(name, options);
      if (stat && name === filePath && preview) {
        preview = false;
        const size = stat.size;
        Object.defineProperty(stat, "size", { get() { reads++; return size; } });
      }
      return stat;
    });
    try {
      await appendRegularFile({ filePath, content: "x" });
      expect(reads).toBe(0);
      preview = true;
      await expect(appendRegularFile({ filePath, content: {} as Uint8Array, maxFileBytes: 2 })).rejects.toThrow(TypeError);
      expect(reads).toBe(0);
      preview = true;
      await appendRegularFile({ filePath, content: "y", maxFileBytes: 2 });
      expect(reads).toBe(1);
      expect(await fs.readFile(filePath, "utf8")).toBe("xy");
    } finally { spy.mockRestore(); }
  });

  it.each([
    ["base64", "Y Q = =\n", "Y W I =\n"],
    ["base64url", "Y Q\n", "Y W I\n"],
    ["hex", "61-stop", "6162-stop"],
  ] as const)("counts the decoded %s bytes", async (encoding, fits, exceeds) => {
    const dir = await tempRoot("fs-safe-encoded-append-");
    for (const [name, append] of [["async", appendRegularFile], ["sync", appendRegularFileSync]] as const) {
      const filePath = path.join(dir, name);
      await fs.writeFile(filePath, "x");
      await append({ filePath, encoding, content: exceeds, maxFileBytes: 2 });
      expect(await fs.readFile(filePath, "utf8")).toBe("x");
      await append({ filePath, encoding, content: fits, maxFileBytes: 2 });
      expect(await fs.readFile(filePath, "utf8")).toBe("xa");
    }
  });
});
