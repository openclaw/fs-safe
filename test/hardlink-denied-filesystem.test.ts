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
import { FileHandoff } from "../src/private-producer-handoff.js";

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
  // Publication must degrade to a fenced copy instead of failing every caller.

  describe("publishFileExclusive", () => {
    it.runIf(Boolean(native))(
      "falls back to a verified copy for link-required when hardlinks are denied",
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
        ).resolves.toMatchObject({ method: "exclusive-copy" });
        await expect(fs.readFile(target, "utf8")).resolves.toBe("content");
      },
    );
  });

  describe("FileHandoff", () => {
    itPosix("publishes by fenced copy and keeps the staged source when link(2) is denied", async () => {
      const root = await tempRoot("fs-safe-handoff-link-denied-");
      const sourcePath = path.join(root, "stage");
      const targetPath = path.join(root, "published");
      await fs.writeFile(sourcePath, "content");
      const identity = fsSync.lstatSync(sourcePath, { bigint: true });
      const handoff = new FileHandoff(
        { assertSourceParent: () => {}, assertTargetParent: () => {}, sourcePath, targetPath },
        identity,
      );

      const linkSpy = vi.spyOn(fsSync, "linkSync").mockImplementation(() => {
        throw Object.assign(new Error("hardlinks are denied on this filesystem"), { code: "EACCES" });
      });

      handoff.publish();
      expect(linkSpy).toHaveBeenCalledTimes(1);
      expect(handoff.publication).toBe("published");
      expect(handoff.copyFallback).toBe(true);
      await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("content");

      // The settlement sequence used by handoffCreatedFile still passes: the
      // pre-retirement inspect expects a "linked" state that never existed in
      // copy mode, so the fence must accept the staged source at nlink 1, and
      // retireSource must keep it because the caller still holds a descriptor.
      const stage = await fs.open(sourcePath, "r");
      try {
        handoff.inspect(stage, 2n);
        handoff.retireSource();
        const { named } = handoff.inspect(stage, 1n);
        expect(named!.nlink).toBe(1n);
      } finally {
        await stage.close();
      }

      // The staged source is retained for caller-side cleanup in copy mode.
      await expect(fs.readFile(sourcePath, "utf8")).resolves.toBe("content");
    });
  });
});
