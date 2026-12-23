import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { movePathWithCopyFallback } from "../src/move-path.js";
import { expectFsSafeError } from "./helpers/security.js";
import { itPosix, useTempDirs } from "./helpers/vitest.js";

const { tempRoot, tempDirs } = useTempDirs();

afterEach(() => {
  vi.restoreAllMocks();
});

async function expectMovedDanglingLink(source: string, target: string): Promise<void> {
  await expect(fs.lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.readlink(target)).resolves.toBe("absent-referent");
  await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
}

describe("dangling symlink move fallback", () => {
  itPosix("moves the link itself through the forced staged route", async () => {
    const root = await tempRoot("fs-safe-move-dangling-staged-");
    const source = path.join(root, "source-link");
    const target = path.join(root, "target-link");
    await fs.symlink("absent-referent", source, "file");

    await movePathWithCopyFallback({
      from: source,
      sourceHardlinks: "reject",
      to: target,
    });

    await expectMovedDanglingLink(source, target);
  });

  itPosix("moves the link itself after an EXDEV rename failure", async () => {
    const root = await tempRoot("fs-safe-move-dangling-exdev-");
    const source = path.join(root, "source-link");
    const target = path.join(root, "target-link");
    await fs.symlink("absent-referent", source, "file");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (from === source && to === target) {
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      }
      await rename(from, to);
    });

    await movePathWithCopyFallback({ from: source, to: target });

    await expectMovedDanglingLink(source, target);
  });

  itPosix("still rejects the same entry through an aliased parent", async () => {
    const root = await tempRoot("fs-safe-move-dangling-same-entry-");
    const realParent = path.join(root, "real");
    const aliasParent = path.join(root, "alias");
    const realPath = path.join(realParent, "source-link");
    await fs.mkdir(realParent);
    await fs.symlink(realParent, aliasParent, "dir");
    await fs.symlink("absent-referent", realPath, "file");

    await expectFsSafeError(
      movePathWithCopyFallback({
        from: path.join(aliasParent, "source-link"),
        sourceHardlinks: "reject",
        to: realPath,
      }),
      "invalid-path",
    );
    await expect(fs.readlink(realPath)).resolves.toBe("absent-referent");
  });
});

async function crossDeviceRoots() {
  const sourceRoot = await fs.realpath(await tempRoot("fs-safe-move-source-"));
  const target = await fs.mkdtemp(path.join("/dev/shm", "fs-safe-move-target-"));
  tempDirs.push(target);
  const targetRoot = await fs.realpath(target);
  expect((await fs.stat(sourceRoot)).dev).not.toBe((await fs.stat(targetRoot)).dev);
  return { sourceRoot, targetRoot };
}

const hasLinuxSharedMemory = process.platform === "linux" && fsSync.existsSync("/dev/shm");

describe.runIf(hasLinuxSharedMemory)("real cross-device dangling symlink move", () => {
  it("moves the link without dereferencing its absent referent", async () => {
    const { sourceRoot, targetRoot } = await crossDeviceRoots();
    const source = path.join(sourceRoot, "source-link");
    const target = path.join(targetRoot, "target-link");
    await fs.symlink("absent-referent", source, "file");

    await movePathWithCopyFallback({ from: source, to: target });

    await expectMovedDanglingLink(source, target);
  });
});

describe.runIf(hasLinuxSharedMemory)("real cross-device hardlink retirement", () => {
  it.each([
    ["default", undefined],
    ["allow", "allow"],
  ] as const)("retires every in-tree alias with sourceHardlinks=%s", async (_label, policy) => {
    const { sourceRoot, targetRoot } = await crossDeviceRoots();
    const source = path.join(sourceRoot, "source");
    const target = path.join(targetRoot, "target");
    const first = path.join(source, "a.txt");
    const second = path.join(source, "b.txt");
    const nested = path.join(source, "nested");
    const third = path.join(nested, "c.txt");
    const external = path.join(sourceRoot, "external.txt");
    await fs.mkdir(source);
    await fs.mkdir(nested);
    await fs.writeFile(first, "shared");
    await fs.link(first, second);
    await fs.link(first, third);
    await fs.link(first, external);

    await movePathWithCopyFallback({
      from: source,
      ...(policy ? { sourceHardlinks: policy } : {}),
      to: target,
    });

    await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" });
    for (const name of ["a.txt", "b.txt", "nested/c.txt"]) {
      await expect(fs.readFile(path.join(target, name), "utf8")).resolves.toBe("shared");
    }
    await expect(fs.readFile(external, "utf8")).resolves.toBe("shared");
    expect((await fs.stat(external)).nlink).toBe(1);
  });
});
