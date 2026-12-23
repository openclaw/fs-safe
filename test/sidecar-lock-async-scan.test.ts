import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireFileLock } from "../src/file-lock.js";
import { root } from "../src/root.js";
import { sidecarStagingPath } from "../src/sidecar-lock-staging.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => vi.restoreAllMocks());

it.each([false, true])("uses a bounded synchronous sweep for a foreign two-link lock (Root=%s)", async rooted => {
  const directory = await tempRoot("fs-safe-linked-foreign-");
  const target = path.join(directory, "state");
  fs.writeFileSync(target + ".lock", "{}");
  fs.linkSync(target + ".lock", path.join(directory, "foreign"));
  const candidates = new Set(Array.from({ length: 130 }, () => sidecarStagingPath(target + ".lock")));
  for (const candidate of candidates) fs.writeFileSync(candidate, "");
  const unrelated = path.join(directory, "unrelated");
  fs.writeFileSync(unrelated, "");
  const sync = vi.spyOn(fs, "lstatSync");
  const asyncStat = vi.spyOn(fsp, "lstat");
  const dirents = vi.spyOn(fsp, "opendir");
  const open = fs.opendirSync;
  let reads = 0;
  vi.spyOn(fs, "opendirSync").mockImplementation((...args) => {
    const entries = open(...args);
    const read = entries.readSync.bind(entries);
    vi.spyOn(entries, "readSync").mockImplementation(() => { reads++; return read(); });
    return entries;
  });
  const operation = acquireFileLock(target, {
    lockRoot: rooted ? await root(directory) : undefined, payload: () => ({}), retry: { retries: 0 },
  });
  await expect(operation).rejects.toMatchObject({ code: rooted ? "path-alias" : "file_lock_timeout" });
  expect(reads).toBeLessThanOrEqual(64);
  expect(dirents).not.toHaveBeenCalled();
  expect(sync.mock.calls.some(([name]) => candidates.has(String(name)))).toBe(false);
  expect(asyncStat.mock.calls.some(([name]) => name === unrelated)).toBe(false);
  expect(asyncStat.mock.calls.filter(([name]) => candidates.has(String(name))).length).toBeGreaterThanOrEqual(130);
  expect(fs.statSync(target + ".lock").nlink).toBe(2);
});

it.each(["stage", "final"])("rechecks the %s after an asynchronous candidate lookup", async replaced => {
  const directory = await tempRoot("fs-safe-linked-replaced-");
  const target = path.join(directory, "state"), final = target + ".lock";
  const stage = sidecarStagingPath(final);
  fs.writeFileSync(final, "{}");
  fs.linkSync(final, stage);
  vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("dead"), { code: "ESRCH" }); });
  vi.spyOn(fs, "opendirSync").mockImplementation(() => {
    let left = 64;
    return { readSync: () => left-- > 0 ? { name: "unrelated" } : null, closeSync() {} } as fs.Dir;
  });
  const lstat = fsp.lstat;
  let changed = false;
  vi.spyOn(fsp, "lstat").mockImplementation(async (...args) => {
    const observed = await Reflect.apply(lstat, fsp, args);
    if (args[0] === stage && !changed) {
      const name = replaced === "stage" ? stage : final;
      fs.unlinkSync(name);
      fs.writeFileSync(name, "successor", { flag: "wx" });
      changed = true;
    }
    return observed;
  });
  await expect(acquireFileLock(target, { payload: () => ({}), retry: { retries: 0 } }))
    .rejects.toMatchObject({ code: "file_lock_timeout" });
  expect(changed).toBe(true);
  expect(fs.readFileSync(stage, "utf8")).toBe(replaced === "stage" ? "successor" : "{}");
  expect(fs.readFileSync(final, "utf8")).toBe(replaced === "final" ? "successor" : "{}");
});
