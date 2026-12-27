import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import {
  configureFsSafeNative,
  __resetFsSafeNativeConfigForTest,
} from "../src/native-config.js";
import {
  __loadBundledNativeForTest,
  __resetNativeLoaderForTest,
  __setNativeLoaderForTest,
  type NativeBinding,
} from "../src/native.js";
import { publishFileExclusive } from "../src/publish-file.js";
import { FileHandoff, handoffCreatedFile, handoffPrivateProducerFile } from "../src/private-producer-handoff.js";
import { writeCallbackSibling } from "../src/sibling-staged-file.js";

const { tempRoot } = useTempDirs();
let native: NativeBinding | undefined;
try {
  native = __loadBundledNativeForTest();
} catch {
  // JS-only environments cannot stage the binding; native-built coverage runs this.
}

afterEach(() => {
  __resetFsSafeNativeConfigForTest();
  __resetNativeLoaderForTest();
  vi.restoreAllMocks();
});

describe("hardlink-denied filesystems", () => {
  // Android's app sandbox, several FUSE filesystems, and some network mounts
  // deny link(2) outright (EACCES/EPERM/EXDEV/ENOTSUP/EOPNOTSUPP/ENOSYS).

  describe("publishFileExclusive", () => {
    it.runIf(Boolean(native))(
      "keeps the link-required contract: the refusal surfaces and the target stays absent",
      async () => {
        const root = await tempRoot("fs-safe-publish-link-denied-");
        const source = path.join(root, "source");
        const target = path.join(root, "target");
        await fs.writeFile(source, "content");

        __setNativeLoaderForTest(() => ({
          ...native!,
          linkBeneath() {
            throw Object.assign(new Error("hardlinks are denied on this filesystem"), { code: "EACCES" });
          },
        }));
        configureFsSafeNative({ mode: "require" });

        await expect(
          publishFileExclusive({ sourcePath: source, targetPath: target, strategy: "link-required" }),
        ).rejects.toMatchObject({ code: "EACCES" });
        await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
      },
    );

    it.runIf(Boolean(native))(
      "degrades a copy-capable strategy to the fenced exclusive copy",
      async () => {
        const root = await tempRoot("fs-safe-publish-link-denied-");
        const source = path.join(root, "source");
        const target = path.join(root, "target");
        await fs.writeFile(source, "content");

        // Stub the clone paths as unavailable too, so the assertion covers the
        // documented degradation rather than this host's reflink support. A real
        // FICLONE here is deliberately not "unavailable" (seccomp/LSM denials
        // stay fatal), so an unpatched host would fail on EACCES instead of
        // exercising the byte-copy fallback.
        const unavailable = () => {
          throw Object.assign(new Error("reflink is unsupported on this filesystem"), {
            code: "ENOTSUP",
          });
        };
        __setNativeLoaderForTest(() => ({
          ...native!,
          linkBeneath() {
            throw Object.assign(new Error("hardlinks are denied on this filesystem"), { code: "EACCES" });
          },
          cloneFileExclusive: unavailable,
          copyFileRangeExclusive: unavailable,
        }));
        configureFsSafeNative({ mode: "require" });

        await expect(
          publishFileExclusive({ sourcePath: source, targetPath: target, strategy: "link-or-copy" }),
        ).resolves.toMatchObject({ method: "exclusive-copy" });
        await expect(fs.readFile(target, "utf8")).resolves.toBe("content");
      },
    );
  });

  describe("FileHandoff (producer route)", () => {
    itPosix(
      "publishes by fenced exclusive copy and returns the destination pin",
      async () => {
        const root = await tempRoot("fs-safe-handoff-link-denied-");
        const sourcePath = path.join(root, "stage");
        const targetPath = path.join(root, "published");
        await fs.writeFile(sourcePath, "content");
        // Explicit chmod: writeFile's mode option is subject to the host umask,
        // and this test asserts exact mode preservation through the copy.
        await fs.chmod(sourcePath, 0o640);
        const identity = fsSync.lstatSync(sourcePath, { bigint: true });
        const assertParents = () => {};

        const linkSpy = vi.spyOn(fsSync, "linkSync").mockImplementation(() => {
          throw Object.assign(new Error("hardlinks are denied on this filesystem"), { code: "EACCES" });
        });

        const handoff = await handoffPrivateProducerFile({
          sourcePath,
          targetPath,
          assertSourceParent: assertParents,
          assertTargetParent: assertParents,
          readWrite: false,
        });
        expect(linkSpy).toHaveBeenCalledTimes(1);

        // The returned pin is the created destination inode, not the staging file.
        const pinned = fsSync.fstatSync(handoff.handle.fd, { bigint: true });
        expect(pinned.ino).toBe(handoff.identity.ino);
        const named = fsSync.lstatSync(targetPath, { bigint: true });
        expect(named.ino).toBe(handoff.identity.ino);
        expect(named.nlink).toBe(1n);
        expect(Number(named.mode & 0o777n)).toBe(0o640);
        await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("content");

        // The staging file is settled: removed from its staging name.
        await expect(fs.access(sourcePath)).rejects.toMatchObject({ code: "ENOENT" });

        handoff.unregister();
        await handoff.handle.close();
      },
    );

    itPosix("never replaces an occupied destination", async () => {
      const root = await tempRoot("fs-safe-handoff-occupied-");
      const sourcePath = path.join(root, "stage");
      const targetPath = path.join(root, "published");
      await fs.writeFile(sourcePath, "new content");
      await fs.writeFile(targetPath, "foreign content");
      const foreignIdentity = fsSync.lstatSync(targetPath, { bigint: true });
      const assertParents = () => {};

      vi.spyOn(fsSync, "linkSync").mockImplementation(() => {
        throw Object.assign(new Error("hardlinks are denied on this filesystem"), { code: "EACCES" });
      });

      await expect(handoffPrivateProducerFile({
        sourcePath,
        targetPath,
        assertSourceParent: assertParents,
        assertTargetParent: assertParents,
        readWrite: false,
      })).rejects.toMatchObject({ code: "already-exists" });

      // The occupied destination is preserved byte-for-byte and by inode.
      await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("foreign content");
      expect(fsSync.lstatSync(targetPath, { bigint: true }).ino).toBe(foreignIdentity.ino);
    });

    itPosix("keeps created-file handoff fail-closed under a link refusal", async () => {
      const root = await tempRoot("fs-safe-handoff-created-");
      const sourcePath = path.join(root, "stage");
      const targetPath = path.join(root, "published");
      await fs.writeFile(sourcePath, "content");
      const identity = fsSync.lstatSync(sourcePath, { bigint: true });
      const source = await fs.open(sourcePath, "r");
      const assertParents = () => {};
      try {
        vi.spyOn(fsSync, "linkSync").mockImplementation(() => {
          throw Object.assign(new Error("hardlinks are denied on this filesystem"), { code: "EACCES" });
        });

        await expect(handoffCreatedFile({
          sourcePath,
          targetPath,
          assertSourceParent: assertParents,
          assertTargetParent: assertParents,
          source,
          identity,
        })).rejects.toMatchObject({ code: "helper-unavailable" });

        // Definite non-publication: no target was created.
        await expect(fs.access(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await source.close();
      }
    });

    itPosix("leaves no destination behind when the copy itself fails", async () => {
      const root = await tempRoot("fs-safe-handoff-copy-failure-");
      const sourcePath = path.join(root, "stage");
      const targetPath = path.join(root, "published");
      await fs.writeFile(sourcePath, "content");
      const assertParents = () => {};

      vi.spyOn(fsSync, "linkSync").mockImplementation(() => {
        throw Object.assign(new Error("hardlinks are denied on this filesystem"), { code: "EACCES" });
      });
      const writeSpy = vi.spyOn(fsSync, "writeSync").mockImplementation(() => {
        throw Object.assign(new Error("simulated copy I/O failure"), { code: "EIO" });
      });

      await expect(handoffPrivateProducerFile({
        sourcePath,
        targetPath,
        assertSourceParent: assertParents,
        assertTargetParent: assertParents,
        readWrite: false,
      })).rejects.toMatchObject({ code: "EIO" });

      // The interrupted copy was removed from the destination name.
      await expect(fs.access(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
      writeSpy.mockRestore();
    });
  });

  describe("writeCallbackSibling (shipped route, native-off)", () => {
    itPosix(
      "completes sibling publication by copy when hardlinks are denied",
      async () => {
        const root = await tempRoot("fs-safe-sibling-route-link-denied-");
        const parent = path.join(root, "dir");
        await fs.mkdir(parent);
        const content = "complete bytes from an isolated producer";

        configureFsSafeNative({ mode: "off" });
        vi.spyOn(fsSync, "linkSync").mockImplementation(() => {
          throw Object.assign(new Error("hardlinks are denied on this filesystem"), { code: "EACCES" });
        });

        const { filePath } = await writeCallbackSibling({
          tempDir: parent,
          tempName: "temp-sibling",
          write: async (producerPath: string) => {
            await fs.writeFile(producerPath, content);
          },
          producerIsolation: "private-directory",
          resolveFinalPath: () => path.join(parent, "final-name"),
          syncTempFile: false,
          syncParentDir: false,
        });

        expect(filePath).toBe(path.join(parent, "final-name"));
        await expect(fs.readFile(filePath, "utf8")).resolves.toBe(content);
        const finalStat = await fs.lstat(filePath);
        expect(finalStat.isFile()).toBe(true);
        expect(finalStat.nlink).toBe(1);

        // The staging sibling is gone and the private workspace was cleaned up:
        // the parent holds exactly the final file.
        const entries = await fs.readdir(parent);
        expect(entries.sort()).toEqual(["final-name"]);
      },
    );
  });
});
