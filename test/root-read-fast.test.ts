import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect } from "vitest";
import { readRootFileFast, root, type Root } from "../src/root.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { itDarwin, itPosix, useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
  __setFsSafeTestHooksForTest();
  Object.defineProperty(process, "platform", originalPlatform);
});

async function fixture() {
  const base = await tempRoot("fs-safe-root-read-fast-");
  const active = path.join(base, "root");
  const outside = path.join(base, "outside");
  await fs.mkdir(path.join(active, "notes"), { recursive: true });
  await fs.mkdir(path.join(outside, "folder"), { recursive: true });
  await fs.writeFile(path.join(active, "notes", "plan.md"), "inside");
  await fs.writeFile(path.join(outside, "plan.md"), "outside");
  return { base, active, outside, scoped: await root(active) };
}

const readFast = (scoped: Root, relativePath: string, options?: { maxBytes?: number }) =>
  readRootFileFast(scoped, relativePath, options);

function recordOpens(): string[] {
  const opened: string[] = [];
  __setFsSafeTestHooksForTest({ beforeOpen(filePath) { opened.push(filePath); } });
  return opened;
}

itPosix("requires a Root created by fs-safe", async () => {
  const { scoped } = await fixture();
  const lookalike = { ...scoped, read: scoped.read.bind(scoped), defaults: scoped.defaults } as unknown as Root;
  await expect(readFast(lookalike, "notes/plan.md")).rejects.toMatchObject({ code: "invalid-path" });
});

itPosix("reads a listed file with the same result as read()", async () => {
  const { scoped } = await fixture();
  const fast = await readFast(scoped, "notes/plan.md");
  const slow = await scoped.read("notes/plan.md");
  expect(fast.buffer.toString()).toBe("inside");
  expect(fast.realPath).toBe(slow.realPath);
  expect(fast.exactIdentity).toEqual(slow.exactIdentity);
  expect(fast.stat.size).toBe(6);
  expect(fast.containment).toBe("best-effort");
});

itPosix("rejects symlinks, hardlinks, oversize files and non-files", async () => {
  const { active, outside, scoped } = await fixture();
  await fs.symlink(path.join(outside, "plan.md"), path.join(active, "notes", "linked.md"));
  await fs.symlink(path.join(active, "notes", "plan.md"), path.join(active, "notes", "inside-link.md"));
  await fs.writeFile(path.join(outside, "linked-source.md"), "outside");
  await fs.link(path.join(outside, "linked-source.md"), path.join(active, "notes", "hardlinked.md"));
  await fs.writeFile(path.join(active, "notes", "big.log"), "x".repeat(64));
  execFileSync("mkfifo", [path.join(active, "notes", "pipe")]);
  const opened = recordOpens();

  await expect(readFast(scoped, "notes/linked.md")).rejects.toMatchObject({ code: "symlink" });
  await expect(readFast(scoped, "notes/inside-link.md")).rejects.toMatchObject({ code: "symlink" });
  await expect(readFast(scoped, "notes")).rejects.toMatchObject({ code: "not-file" });
  await expect(readFast(scoped, "notes/pipe")).rejects.toMatchObject({ code: "not-file" });
  await expect(readFast(scoped, "notes/missing.md")).rejects.toMatchObject({ code: "not-found" });
  expect(opened, "links, folders and FIFOs are refused before opening").toEqual([]);
  await expect(readFast(scoped, "notes/hardlinked.md")).rejects.toMatchObject({ code: "hardlink" });
  await expect(readFast(scoped, "notes/big.log", { maxBytes: 16 })).rejects.toMatchObject({ code: "too-large" });
});

itPosix("refuses paths behind a symlinked parent before opening anything", async () => {
  const { active, outside, scoped } = await fixture();
  await fs.symlink(outside, path.join(active, "linked-dir"));
  await fs.symlink("/dev", path.join(active, "devices"));
  const opened = recordOpens();
  for (const target of ["linked-dir/plan.md", "linked-dir/missing.md", "linked-dir/folder", "devices/null"]) {
    await expect(readFast(scoped, target)).rejects.toMatchObject({ code: "path-mismatch" });
  }
  expect(opened).toEqual([]);
  await expect(readFast(scoped, "gone/plan.md")).rejects.toMatchObject({ code: "not-found" });
});

itPosix("hands non-canonical spellings to read() and its symlink rejection", async () => {
  const { active, outside, scoped } = await fixture();
  await fs.symlink(outside, path.join(active, "linked-dir"));
  const opened = recordOpens();
  await expect(readFast(scoped, "linked-dir/../notes/plan.md")).rejects.toMatchObject({ category: "policy" });
  await expect(readFast(scoped, "notes/plan.md/")).rejects.toBeInstanceOf(Error);
  await expect(readFast(scoped, "notes/./plan.md")).resolves.toMatchObject({ realPath: path.join(scoped.rootReal, "notes", "plan.md") });
  expect(opened.every(filePath => !filePath.includes(".."))).toBe(true);
});

itPosix("applies the Root maxBytes default and ignores permissive link defaults", async () => {
  const { active, outside } = await fixture();
  await fs.symlink(path.join(active, "notes", "plan.md"), path.join(active, "notes", "inside-link.md"));
  await fs.writeFile(path.join(outside, "linked-source.md"), "outside");
  await fs.link(path.join(outside, "linked-source.md"), path.join(active, "notes", "hardlinked.md"));
  const permissive = await root(active, { maxBytes: 3, symlinks: "follow-within-root", hardlinks: "allow" });
  await expect(readFast(permissive, "notes/plan.md")).rejects.toMatchObject({ code: "too-large" });
  await expect(readFast(permissive, "notes/inside-link.md", { maxBytes: 64 })).rejects.toMatchObject({ code: "symlink" });
  await expect(readFast(permissive, "notes/hardlinked.md", { maxBytes: 64 })).rejects.toMatchObject({ code: "hardlink" });
});

itPosix("rejects a parent directory swapped for an outside symlink just before open", async () => {
  const { base, active, scoped } = await fixture();
  __setFsSafeTestHooksForTest({
    beforeOpen() {
      fsSync.renameSync(path.join(active, "notes"), path.join(base, "notes-moved"));
      fsSync.symlinkSync(path.join(base, "outside"), path.join(active, "notes"));
    },
  });
  await expect(readFast(scoped, "notes/plan.md")).rejects.toMatchObject({ code: "path-mismatch" });
});

itPosix("rejects a file replaced between the first observation and open", async () => {
  const { active, scoped } = await fixture();
  __setFsSafeTestHooksForTest({
    beforeOpen() {
      fsSync.writeFileSync(path.join(active, "notes", "replacement.md"), "replacement");
      fsSync.renameSync(path.join(active, "notes", "replacement.md"), path.join(active, "notes", "plan.md"));
    },
  });
  await expect(readFast(scoped, "notes/plan.md")).rejects.toMatchObject({ code: "path-mismatch" });
});

itPosix("rejects a parent directory moved away after open", async () => {
  const { base, active, scoped } = await fixture();
  __setFsSafeTestHooksForTest({
    afterOpen() {
      fsSync.renameSync(path.join(active, "notes"), path.join(base, "notes-moved"));
      fsSync.symlinkSync(path.join(base, "notes-moved"), path.join(active, "notes"));
    },
  });
  await expect(readFast(scoped, "notes/plan.md")).rejects.toMatchObject({ code: "path-mismatch" });
});

itPosix.each(["linux", "darwin"] as const)(
  "rejects an outside file hardlinked into place after an open through a swapped parent (%s path check)",
  async (platform) => {
    const { base, active, outside, scoped } = await fixture();
    Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
    __setFsSafeTestHooksForTest({
      beforeOpen() {
        fsSync.renameSync(path.join(active, "notes"), path.join(base, "notes-moved"));
        fsSync.symlinkSync(outside, path.join(active, "notes"));
      },
      afterOpen() {
        fsSync.unlinkSync(path.join(active, "notes"));
        fsSync.mkdirSync(path.join(active, "notes"));
        fsSync.linkSync(path.join(outside, "plan.md"), path.join(active, "notes", "plan.md"));
      },
    });
    await expect(readFast(scoped, "notes/plan.md")).rejects.toMatchObject({ category: "policy" });
  },
);

itPosix("refuses a root that was replaced before the call without opening anything", async () => {
  const { base, active, scoped } = await fixture();
  await fs.writeFile(path.join(base, "outside", "secret.md"), "outside");
  await fs.rename(active, path.join(base, "root-moved"));
  await fs.symlink(path.join(base, "outside"), active);
  const opened = recordOpens();
  await expect(readFast(scoped, "secret.md")).rejects.toMatchObject({ code: "path-mismatch" });
  await expect(readFast(scoped, "folder/plan.md")).rejects.toMatchObject({ code: "path-mismatch" });
  expect(opened).toEqual([]);
});

itPosix("rejects a root replaced by another directory with the same contents", async () => {
  const { base, active, scoped } = await fixture();
  __setFsSafeTestHooksForTest({
    beforeOpen() {
      fsSync.renameSync(active, path.join(base, "root-moved"));
      fsSync.mkdirSync(path.join(active, "notes"), { recursive: true });
      fsSync.writeFileSync(path.join(active, "notes", "plan.md"), "replacement");
    },
  });
  await expect(readFast(scoped, "notes/plan.md")).rejects.toMatchObject({ code: "path-mismatch" });
});

itDarwin("rejects a case variant instead of canonicalizing it", async () => {
  const { scoped } = await fixture();
  await expect(readFast(scoped, "NOTES/plan.md")).rejects.toMatchObject({ category: "policy" });
});
