import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { replaceFileAtomic, replaceFileAtomicSync } from "../src/atomic.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const denied = () => { throw Object.assign(new Error("rename denied"), { code: "EPERM" }); };

for (const mode of ["sync", "async"] as const) {
  const common = ["short", "excessive", "fraction", "zero"] as const;
  const reports = mode === "async" ? [...common, "zero-progress" as const] : common;
  for (const report of reports) {
    it(`handles ${report} progress during ${mode} copy fallback`, async () => {
      const dir = await tempRoot("fs-safe-copy-progress-");
      const filePath = path.join(dir, "value");
      fs.writeFileSync(filePath, "original");
      const params = {
        filePath, content: "new bytes", copyFallbackOnPermissionError: true,
        copyFallbackRestore: "restore-original" as const, maxRestoreBytes: 64,
      };
      const offsets: number[] = [];
      let observations = 0;
      // After the first invalid report, let the ordinary restore complete.
      const firstReport = (length: number) => {
        if (offsets.length !== 1 || report === "short") return undefined;
        return report === "excessive" ? length + 1 : report === "fraction" ? 0.5 : 0;
      };
      async function replace(): Promise<void> {
        if (mode === "sync") {
          replaceFileAtomicSync({ ...params, fileSystem: {
            ...fs, renameSync: denied,
            writeSync: ((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
              offsets.push(offset);
              return firstReport(length) ?? fs.writeSync(fd, buffer, offset, Math.min(length, 2), position);
            }) as typeof fs.writeSync,
          } });
        } else {
          await replaceFileAtomic({ ...params, fileSystem: { promises: {
            ...promises, rename: async () => denied(),
            open: async (candidate, flags, perms) => {
              const handle = await promises.open(candidate, flags, perms);
              if (candidate !== filePath) return handle;
              return new Proxy(handle, {
                get(target, key) {
                  if (key === "write") return async (buffer: Buffer, offset: number, length: number, position: number) => {
                    offsets.push(offset);
                    const count = firstReport(length) ?? (await target.write(buffer, offset, Math.min(length, 2), position)).bytesWritten;
                    let reads = 0;
                    return { get bytesWritten() {
                      observations++;
                      if (++reads > 2) throw new Error("unexpected third byte count observation");
                      return reads === 1 && (count !== 0 || report === "zero-progress") ? 1 : count;
                    } };
                  };
                  const value = Reflect.get(target, key);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              });
            },
          } } });
        }
      }
      if (report === "short") {
        await replace();
        expect(offsets).toEqual([0, 2, 4, 6, 8]);
        expect(fs.readFileSync(filePath, "utf8")).toBe("new bytes");
      } else {
        await expect(replace()).rejects.toMatchObject({
          code: "helper-failed", details: { cleanup: "restored" },
          cause: { message: report === "zero" || report === "zero-progress" ? "Copy fallback write made no progress" : "Invalid copy fallback write byte count" },
        });
        expect(offsets).toEqual([0, 0, 2, 4, 6]);
        expect(fs.readFileSync(filePath, "utf8")).toBe("original");
      }
      if (mode === "async") expect(observations).toBe(2 * offsets.length - (report === "zero" ? 1 : 0));
      expect(fs.readdirSync(dir)).toEqual(["value"]);
    });
  }
}
