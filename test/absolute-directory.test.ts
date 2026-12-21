import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itPosix, useRealTempDirs } from "./helpers/vitest.js";
import { ensureAbsoluteDirectory } from "../src/absolute-path.js";
import { realpathSync } from "../src/realpath.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => vi.restoreAllMocks());

const scopeLabel = "output directory";

describe("ensureAbsoluteDirectory", () => {
  it("safely creates missing absolute directory parents from a real ancestor", async () => {
    const root = await tempRoot("fs-safe-absolute-dir-");
    const targetDir = path.join(root, "nested", "deeper");
    await expect(ensureAbsoluteDirectory(targetDir, { scopeLabel, mode: 0o700 }))
      .resolves.toEqual({ ok: true, path: targetDir });
    expect((await fs.stat(targetDir)).isDirectory()).toBe(true);
  });

  it("rejects relative absolute-directory inputs", async () => {
    await expect(ensureAbsoluteDirectory(path.join("..", "..", "..", "escape"), { scopeLabel }))
      .resolves.toMatchObject({ ok: false, code: "invalid-path" });
  });

  it.each([
    { position: "target", name: "file.txt", suffix: "" },
    { position: "intermediate component", name: "file", suffix: "child" },
  ])("rejects a regular file as the $position", async ({ name, suffix }) => {
    const file = path.join(await tempRoot("fs-safe-absolute-dir-file-"), name);
    await fs.writeFile(file, "file");
    await expect(ensureAbsoluteDirectory(path.join(file, suffix), { scopeLabel }))
      .resolves.toMatchObject({ ok: false, code: "not-file" });
  });

  itPosix.each(["nested", "existing/new"])("rejects a symlink before %s", async suffix => {
    const root = await tempRoot("fs-safe-absolute-dir-link-");
    const outside = await tempRoot("fs-safe-absolute-dir-outside-");
    const link = path.join(root, "link");
    if (suffix === "existing/new") await fs.mkdir(path.join(outside, "existing"));
    await fs.symlink(outside, link);
    await expect(ensureAbsoluteDirectory(path.join(link, suffix), { scopeLabel }))
      .resolves.toMatchObject({ ok: false, code: "symlink" });
    if (suffix === "nested") await expect(fs.readdir(outside)).resolves.toEqual([]);
    else await expect(fs.stat(path.join(outside, suffix))).rejects.toMatchObject({ code: "ENOENT" });
  });

  itPosix("rejects absolute directory creation when an existing parent is swapped before mkdir", async () => {
    const root = await tempRoot("fs-safe-absolute-dir-race-");
    const outside = await tempRoot("fs-safe-absolute-dir-race-outside-");
    const parentDir = path.join(root, "parent");
    const targetDir = path.join(parentDir, "child");
    await fs.mkdir(parentDir);

    const realLstat = fsSync.lstatSync.bind(fsSync);
    let swapped = false;
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const candidate = String(args[0]);
      if (!swapped && candidate === targetDir) {
        swapped = true;
        fsSync.renameSync(parentDir, `${parentDir}-real`);
        fsSync.symlinkSync(outside, parentDir, "dir");
      }
      return realLstat(...args);
    });

    await expect(ensureAbsoluteDirectory(targetDir, { scopeLabel }))
      .resolves.toMatchObject({ ok: false, code: "symlink" });

    expect(swapped).toBe(true);
    await expect(fs.stat(path.join(outside, "child"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  itPosix("rejects absolute directory creation when the existing target changes before return", async () => {
    const root = await tempRoot("fs-safe-absolute-dir-target-race-");
    const outside = await tempRoot("fs-safe-absolute-dir-target-race-outside-");
    const targetDir = path.join(root, "target");
    await fs.mkdir(targetDir);

    const realRealpath = realpathSync.native;
    let swapped = false;
    vi.spyOn(realpathSync, "native").mockImplementation((...args) => {
      const candidate = String(args[0]);
      if (!swapped && candidate === targetDir) {
        swapped = true;
        const resolved = realRealpath(...args);
        fsSync.renameSync(targetDir, `${targetDir}-real`);
        fsSync.symlinkSync(outside, targetDir, "dir");
        return resolved;
      }
      return realRealpath(...args);
    });

    await expect(ensureAbsoluteDirectory(targetDir, { scopeLabel }))
      .resolves.toMatchObject({ ok: false, code: "symlink" });
    expect(swapped).toBe(true);
  });

  it("rethrows operational absolute directory creation failures", async () => {
    const root = await tempRoot("fs-safe-absolute-dir-io-");
    const targetDir = path.join(root, "nested");
    const realMkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, "mkdir").mockImplementation(async (...args) => {
      if (String(args[0]) === targetDir) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return await realMkdir(...args);
    });

    await expect(ensureAbsoluteDirectory(targetDir, { scopeLabel }))
      .rejects.toMatchObject({ code: "EACCES" });
  });
});
