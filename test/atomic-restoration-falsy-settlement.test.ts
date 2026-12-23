import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { replaceFileAtomic, replaceFileAtomicSync } from "../src/atomic.js";
import type { FsSafeError } from "../src/errors.js";
import { captureAsync, captureSync, expectAggregate, FAILURE_VALUES, thrownValue } from "./helpers/atomic-settlement.js";
import { bindHandle } from "./helpers/file-handle-proxy.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

describe("copy fallback restoration falsy causes", () => {
  for (const { label, value } of FAILURE_VALUES.filter(({ value }) => !value)) {
    it.each(["async", "sync"] as const)(`retains %s restoration failure ${label} in the cause chain`, async (mode) => {
      const root = await tempRoot(`fs-safe-falsy-restore-${mode}-`);
      const filePath = path.join(root, "value");
      await fs.writeFile(filePath, "original");
      const writeFailure = new Error("replacement write failed");
      let writes = 0;
      const failWrite = (): never => { throw ++writes === 1 ? writeFailure : value; };
      const denied = (): never => { throw Object.assign(new Error("rename denied"), { code: "EPERM" }); };
      const destination = (candidate: fsSync.PathLike, flags?: string | number) =>
        candidate === filePath && typeof flags === "number" && (flags & fsSync.constants.O_RDWR);
      const options = {
        filePath, content: "replacement", copyFallbackOnPermissionError: true,
        copyFallbackRestore: "restore-original" as const, maxRestoreBytes: 1024,
      };
      let destinationFd: number | undefined;
      const outcome = mode === "async"
        ? await captureAsync(() => replaceFileAtomic({
          ...options,
          fileSystem: { promises: {
            ...fs,
            rename: async () => denied(),
            async open(candidate, flags, mode) {
              const handle = await fs.open(candidate, flags, mode);
              return destination(candidate, flags)
                ? bindHandle(handle, { write: async () => failWrite() })
                : handle;
            },
          } },
        }))
        : captureSync(() => replaceFileAtomicSync({
          ...options,
          fileSystem: {
            ...fsSync,
            renameSync: denied,
            openSync(candidate, flags, mode) {
              const fd = fsSync.openSync(candidate, flags, mode);
              if (destination(candidate, flags)) destinationFd = fd;
              return fd;
            },
            writeSync(fd) {
              if (fd !== destinationFd) throw new Error("Unexpected non-destination writeSync call");
              return failWrite();
            },
          },
        }));

      const failure = thrownValue(outcome) as FsSafeError;
      expect(failure.code).toBe("helper-failed");
      expect(failure.details).toEqual({ cleanup: "restore-failed" });
      expectAggregate(failure.cause, "copy fallback and original restoration both failed",
        (first) => expect(first).toBe(writeFailure), value);
      expect(writes).toBe(2);
      await expect(fs.readFile(filePath)).resolves.toEqual(Buffer.alloc(0));
      expect(await fs.readdir(root)).toEqual(["value"]);
    });
  }
});
