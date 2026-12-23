import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __resetNativeLoaderForTest, __setNativeLoaderForTest } from "../src/native.js";
import { root } from "../src/root.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => {
  __resetNativeLoaderForTest();
  __resetFsSafeNativeConfigForTest();
});

it.each(["removed", "file"] as const)("keeps a typed stale-Root error when ensureRoot finds its directory %s", async replacement => {
  configureFsSafeNative({ mode: "off" });
  const parent = await tempRoot("fs-safe-ensure-root-stale-");
  const directory = path.join(parent, "root");
  fs.mkdirSync(directory);
  const safe = await root(directory);
  fs.rmdirSync(directory);
  if (replacement === "file") fs.writeFileSync(directory, "replacement");
  const load = vi.fn(() => ({
    openBeneath() { throw new Error("stale Root must reject before native dispatch"); },
    mkdirChildBeneath() { throw new Error("stale Root must not create a child"); },
    closeOwnedFd(fd: number) { fs.closeSync(fd); },
  }));
  __setNativeLoaderForTest(load);
  configureFsSafeNative({ mode: "require" });

  await expect(safe.ensureRoot()).rejects.toMatchObject({
    name: "FsSafeError", code: "path-mismatch",
  });
  expect(load).not.toHaveBeenCalled();
});

for (const operation of ["mkdir", "openWritable", "append"] as const) {
  it(`${operation} preserves the boundary replaced by a live authority callback`, async () => {
    const directory = await tempRoot("fs-safe-mkdir-authority-");
    const boundary = path.join(directory, "root");
    const saved = path.join(directory, "saved");
    const outside = path.join(directory, "outside");
    fs.mkdirSync(boundary);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(boundary, "sentinel"), "original");
    fs.writeFileSync(path.join(outside, "sentinel"), "outside");
    const scoped = await root(boundary);
    let swapped = false;
    const options = { assertBeforeMutation() {
      if (swapped) return;
      fs.renameSync(boundary, saved);
      fs.symlinkSync(outside, boundary, process.platform === "win32" ? "junction" : "dir");
      swapped = true;
    } };
    let failure: unknown;
    try {
      if (operation === "mkdir") await scoped.mkdir("child", options);
      else if (operation === "append") await scoped.append("child/file", "forbidden", options);
      else {
        const opened = await scoped.openWritable("child/file", options);
        await opened.handle.close();
      }
    } catch (error) { failure = error; }
    expect(swapped).toBe(true);
    expect(fs.lstatSync(boundary).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(boundary)).toBe(fs.realpathSync(outside));
    expect(failure).toBeDefined();
    expect(fs.existsSync(path.join(outside, "child"))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "sentinel"), "utf8")).toBe("outside");
    expect(fs.readFileSync(path.join(saved, "sentinel"), "utf8")).toBe("original");
  });
}
