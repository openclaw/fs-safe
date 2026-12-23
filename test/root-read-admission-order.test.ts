import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, vi } from "vitest";
import * as realpathOwner from "../src/realpath.js";
import { openRootFile } from "../src/root-file.js";
import { root } from "../src/root.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { expectClosedWithoutReading, observeOpenedHandle } from "./helpers/root-read-observer.js";
import { itPosix, useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  __setFsSafeTestHooksForTest();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
});

async function admissionFixture(prefix: string) {
  const base = await tempRoot(prefix);
  const active = path.join(base, "root");
  const relativePath = "value";
  const filePath = path.join(active, relativePath);
  await fs.mkdir(active);
  await fs.writeFile(filePath, "original");
  const scoped = await root(active);
  return { base, active, filePath, relativePath, scoped, observed: observeOpenedHandle(filePath) };
}

itPosix.each(["reject", "follow-parents-within-root", "follow-within-root"] as const)(
  "admits one descriptor through the ordered final observations (%s)",
  async (symlinks) => {
    const { active, filePath, relativePath, scoped, observed } = await admissionFixture("fs-safe-root-read-admission-order-");
    const phases: string[] = [];
    let recording = false;
    let rootObservations = 0, yieldedInsideFence = false;
    const open = vi.spyOn(fs, "open");
    for (const operation of ["lstat", "stat"] as const) {
      const actual = fs[operation].bind(fs);
      vi.spyOn(fs, operation).mockImplementation((...args) => {
        if (recording) {
          expect(args[1]?.bigint).toBe(true);
          if (String(args[0]) === active) {
            if (++rootObservations === 1) queueMicrotask(() => { yieldedInsideFence = true; });
          }
          phases.push(String(args[0]) === active
            ? "root" : operation === "lstat" ? "path:nofollow" : "path:follow");
        }
        return actual(...args);
      });
    }
    const realpath = realpathOwner.realpathNative;
    vi.spyOn(realpathOwner, "realpathNative").mockImplementation((...args) => {
      if (recording) {
        expect(String(args[0])).toBe(filePath);
        phases.push("realpath");
      }
      return realpath(...args);
    });
    const genericAdmission = vi.fn();
    __setFsSafeTestHooksForTest({
      afterRootReadPathResolution() { recording = true; },
      afterOpen(candidate, handle) {
        observed.hook(candidate, handle);
        phases.push("open");
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, "stat").mockImplementation((...args) => {
          if (recording) phases.push(args[0]?.bigint ? "descriptor:bigint" : "descriptor:numeric");
          return stat(...args);
        });
      },
      afterOpenedPathIdentityCheck: genericAdmission,
      beforeRootReadFinalFence() { phases.push("final"); },
      afterRootReadFinalPathIdentityCheck() { phases.push("canonical:admitted"); },
    });

    const result = await scoped.open(relativePath, { symlinks });
    recording = false;
    try {
      expect(phases).toEqual([
        "path:nofollow", "open", "descriptor:bigint", "final",
        "root", symlinks === "follow-within-root" ? "path:follow" : "path:nofollow",
        "realpath", "path:nofollow", "canonical:admitted", "root",
      ]);
      expect(open).toHaveBeenCalledTimes(1);
      expect(rootObservations).toBe(2);
      expect(yieldedInsideFence).toBe(true);
      expect(genericAdmission).not.toHaveBeenCalled();
      expect(result.realPath).toBe(filePath);
      expect(result.handle).toBe(observed.handle);
      expect(observed.close).not.toHaveBeenCalled();
      expect(observed.read).not.toHaveBeenCalled();
      expect(observed.readFile).not.toHaveBeenCalled();
    } finally {
      await result.handle.close();
    }
    expect(observed.close).toHaveBeenCalledTimes(1);
  },
);

itPosix.each(["beforeRootReadFinalFence", "afterRootReadFinalPathIdentityCheck"] as const)(
  "closes exactly once without reading when %s throws",
  async (hook) => {
    const { relativePath, scoped, observed } = await admissionFixture("fs-safe-root-read-hook-failure-");
    const failure = new Error("injected admission hook failure");
    __setFsSafeTestHooksForTest({
      afterOpen: observed.hook,
      [hook]() { throw failure; },
    });

    await expect(scoped.readText(relativePath)).rejects.toBe(failure);
    expectClosedWithoutReading(observed);
  },
);

itPosix.each(["root", "leaf"] as const)("rejects a %s replacement while final admission awaits", async replacement => {
  const { base, active: directory, filePath, scoped, observed } = await admissionFixture("fs-safe-read-await-");
  let final = false, swapped = false;
  __setFsSafeTestHooksForTest({
    afterOpen: observed.hook,
    beforeRootReadFinalFence() { final = true; },
  });
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    const stat = await lstat(...args);
    if (final && !swapped && String(args[0]) === (replacement === "root" ? directory : filePath)) {
      swapped = true;
      if (replacement === "root") {
        await fs.rename(directory, path.join(base, "displaced"));
        await fs.mkdir(directory);
      } else await fs.rename(filePath, path.join(directory, "displaced"));
      await fs.writeFile(filePath, "replacement");
    }
    return stat;
  });
  await expect(scoped.readText("value")).rejects.toMatchObject({ code: "path-mismatch" });
  expect(swapped).toBe(true);
  expectClosedWithoutReading(observed);
});

itPosix("rejects a root-file canonical leaf replaced during awaited final resolution", async () => {
  const directory = await tempRoot("fs-safe-root-file-await-");
  const filePath = path.join(directory, "value");
  await fs.writeFile(filePath, "original");
  const resolve = realpathOwner.realpathNative;
  let swapped = false;
  vi.spyOn(realpathOwner, "realpathNative").mockImplementation(async candidate => {
    const canonical = await resolve(candidate);
    if (!swapped && candidate === filePath) {
      swapped = true;
      await fs.rename(filePath, path.join(directory, "displaced"));
      await fs.writeFile(filePath, "replacement");
    }
    return canonical;
  });
  const opened = await openRootFile({ absolutePath: filePath, rootPath: directory, boundaryLabel: "fixture" });
  expect(swapped).toBe(true);
  expect(opened).toMatchObject({ ok: false, reason: "validation", error: { code: "path-mismatch" } });
});

itPosix("retains the Windows final fence without yielding between root observations", async () => {
  const directory = await tempRoot("fs-safe-windows-final-order-");
  await fs.writeFile(path.join(directory, "value"), "payload");
  const scoped = await root(directory);
  Object.defineProperty(process, "platform", { value: "win32" });
  let final = false, observations = 0, yielded = false;
  __setFsSafeTestHooksForTest({ beforeRootReadFinalFence() { final = true; } });
  const lstat = fsSync.lstatSync.bind(fsSync);
  vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
    if (final && String(args[0]) === directory) {
      expect(yielded).toBe(false);
      if (++observations === 1) queueMicrotask(() => { yielded = true; });
    }
    return lstat(...args);
  });
  const opened = await scoped.open("value");
  try { expect(observations).toBe(2); }
  finally { await opened.handle.close(); }
});
