import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectFsSafeErrorSync } from "./helpers/security.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { useTempDirs } from "./helpers/vitest.js";
import {
  __resetFsSafeNativeConfigForTest,
  configureFsSafeNative,
  getFsSafeNativeConfig,
} from "../src/native-config.js";
import {
  __nativeLoaderDetectorsForTest,
  __nativeTargetForTest,
  __resetNativeLoaderForTest,
  __setNativeLoaderForTest,
  getNativeBinding,
  getNativeFallbackDiagnostic,
  type NativeBinding,
} from "../src/native.js";

const { tempRoot } = useTempDirs();

const envKeys = [
  "FS_SAFE_NATIVE_MODE",
  "OPENCLAW_FS_SAFE_NATIVE_MODE",
] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

afterEach(() => {
  vi.restoreAllMocks();
  __resetFsSafeNativeConfigForTest();
  __resetNativeLoaderForTest();
  for (const key of envKeys) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("native helper configuration", () => {
  it("reads the environment and lets programmatic configuration win", () => {
    process.env.FS_SAFE_NATIVE_MODE = "off";
    expect(getFsSafeNativeConfig()).toEqual({ mode: "off" });
    configureFsSafeNative({ mode: "require" });
    expect(getFsSafeNativeConfig()).toEqual({ mode: "require" });
  });

  it("accepts documented boolean and compatibility mode spellings", () => {
    process.env.FS_SAFE_NATIVE_MODE = "required";
    expect(getFsSafeNativeConfig()).toEqual({ mode: "require" });
    process.env.FS_SAFE_NATIVE_MODE = "never";
    expect(getFsSafeNativeConfig()).toEqual({ mode: "off" });
    process.env.FS_SAFE_NATIVE_MODE = "true";
    expect(getFsSafeNativeConfig()).toEqual({ mode: "auto" });
  });

  it("falls back in auto mode and fails closed in require mode", () => {
    const unavailable = vi.fn(() => {
      throw Object.assign(new Error("missing binding"), { code: "MODULE_NOT_FOUND" });
    });
    __setNativeLoaderForTest(unavailable);
    configureFsSafeNative({ mode: "auto" });
    expect(getNativeBinding()).toBeUndefined();
    expect(unavailable).toHaveBeenCalledTimes(1);

    configureFsSafeNative({ mode: "require" });
    expectFsSafeErrorSync(() => getNativeBinding(), "helper-unavailable");
    expect(unavailable).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing", Object.assign(new Error("missing binding"), { code: "MODULE_NOT_FOUND" })],
    ["corrupt", Object.assign(new Error("file too short"), { code: "ERR_DLOPEN_FAILED" })],
    ["wrong architecture", Object.assign(new Error("incompatible architecture"), { code: "ERR_DLOPEN_FAILED" })],
  ])("applies every mode consistently to a %s helper", (_variant, loadFailure) => {
    const loader = vi.fn(() => {
      throw loadFailure;
    });
    __setNativeLoaderForTest(loader);

    configureFsSafeNative({ mode: "off" });
    expect(getNativeBinding()).toBeUndefined();
    expect(loader).not.toHaveBeenCalled();

    configureFsSafeNative({ mode: "auto" });
    expect(getNativeBinding()).toBeUndefined();
    expect(loader).toHaveBeenCalledOnce();

    configureFsSafeNative({ mode: "require" });
    expect(() => getNativeBinding()).toThrow(
      expect.objectContaining({ code: "helper-unavailable", cause: loadFailure }),
    );
    expect(loader).toHaveBeenCalledOnce();
  });

  it("keeps loader and configuration resets isolated and deterministic", () => {
    const first = vi.fn(() => {
      throw new Error("first load failed");
    });
    __setNativeLoaderForTest(first);
    configureFsSafeNative({ mode: "auto" });
    expect(getNativeBinding()).toBeUndefined();

    __resetFsSafeNativeConfigForTest();
    configureFsSafeNative({ mode: "require" });
    expectFsSafeErrorSync(() => getNativeBinding(), "helper-unavailable");
    expect(first).toHaveBeenCalledOnce();

    const present = { closeOwnedFd: vi.fn() } as unknown as NativeBinding;
    const second = vi.fn(() => present);
    __setNativeLoaderForTest(second);
    expect(getNativeBinding()).toBe(present);
    expect(second).toHaveBeenCalledOnce();
  });

  it("does not attempt to load the binding in off mode", () => {
    const loader = vi.fn(() => ({}) as NativeBinding);
    __setNativeLoaderForTest(loader);
    configureFsSafeNative({ mode: "off" });
    expect(getNativeBinding()).toBeUndefined();
    expect(loader).not.toHaveBeenCalled();
  });

  it.each([undefined, true])("rejects a helper with invalid close ownership (%s) before descriptor allocation", (closeOwnedFd) => {
    const openBeneath = vi.fn();
    const loader = vi.fn(() => ({ openBeneath, closeOwnedFd }) as unknown as NativeBinding);
    __setNativeLoaderForTest(loader);
    configureFsSafeNative({ mode: "auto" });
    expect(getNativeBinding()).toBeUndefined();
    configureFsSafeNative({ mode: "require" });
    expectFsSafeErrorSync(() => getNativeBinding(), "helper-unavailable");
    expect(loader).toHaveBeenCalledOnce();
    expect(openBeneath).not.toHaveBeenCalled();
  });
});

describe("platform native loader", () => {
  const hostBinding = loadTestNative("optional");

  it.runIf(Boolean(hostBinding))("loads the platform binary for the host target", () => {
    expect(hostBinding?.closeOwnedFd).toBeTypeOf("function");
    expect(hostBinding?.openBeneath).toBeTypeOf("function");
    expect(hostBinding?.sha256File).toBeTypeOf("function");
  });

  it("maps every platform target without probing the host", () => {
    expect(__nativeTargetForTest("android", "arm64")).toBe("android-arm64");
    expect(__nativeTargetForTest("android", "arm64", true)).toBe("android-arm64");
    expect(__nativeTargetForTest("android", "x64")).toBeUndefined();
    expect(__nativeTargetForTest("linux", "x64")).toBe("linux-x64-gnu");
    expect(__nativeTargetForTest("linux", "x64", true)).toBe("linux-x64-musl");
    expect(__nativeTargetForTest("linux", "arm64")).toBe("linux-arm64-gnu");
    expect(__nativeTargetForTest("linux", "arm64", true)).toBe("linux-arm64-musl");
    expect(__nativeTargetForTest("darwin", "x64")).toBe("darwin-x64");
    expect(__nativeTargetForTest("darwin", "arm64")).toBe("darwin-arm64");
    expect(__nativeTargetForTest("win32", "x64")).toBe("win32-x64-msvc");
    expect(__nativeTargetForTest("win32", "arm64")).toBe("win32-arm64-msvc");
    expect(__nativeTargetForTest("win32", "ia32")).toBeUndefined();
    expect(__nativeTargetForTest("freebsd", "x64")).toBe("freebsd-x64");
    expect(__nativeTargetForTest("freebsd", "arm64")).toBe("freebsd-arm64");
    expect(__nativeTargetForTest("freebsd", "ia32")).toBeUndefined();
    expect(__nativeTargetForTest("linux", "ppc64")).toBeUndefined();
  });

  // Node's full getReport() resolves native stacks via DbgHelp on Windows;
  // the live probe took 8s in CI even though it never spawns a process.
  it("runs only non-executing libc probes", () => {
    const detected = __nativeLoaderDetectorsForTest();
    expect([true, false, undefined]).toContain(detected.report);
    expect([true, undefined]).toContain(detected.filesystem);
    expect([true, false, undefined]).toContain(detected.elfInterpreter);
    if (process.platform === "linux") {
      expect(detected.elfInterpreter).toBeTypeOf("boolean");
    }
  }, process.platform === "win32" ? 30_000 : undefined);

  it("contains no import-time process execution path", () => {
    const loader = readFileSync(fileURLToPath(new URL("../src/native.ts", import.meta.url)), "utf8");
    expect(loader).not.toMatch(/(?:child_process|execSync|execFileSync|spawnSync|\bspawn\s*\()/);
    expect(loader).toContain("isMuslFromElfInterpreter");
    expect(loader).toContain("Unknown Linux libc: try the glibc binary");
    expect(loader).toContain("@openclaw/fs-safe-");
    expect(loader).not.toContain("dist/native");
  });
});

describe("bundled native loader", () => {
  it("preserves ordinary file-module package metadata", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const diagnostic = getNativeFallbackDiagnostic();
    const host = `@openclaw/fs-safe-${process.platform}-${process.arch}`;
    const packages = Object.keys(manifest.optionalDependencies).filter((name) =>
      name === host || name.startsWith(host + "-"),
    );
    expect(diagnostic.reason).toBe("not-probed");
    expect(packages.length ? packages : [undefined]).toContain(diagnostic.packageName);
    expect(diagnostic.packageVersion).toBe(manifest.optionalDependencies[diagnostic.packageName ?? ""]);
  });

  it("copies a guarded file from a standalone data URL without loading the native addon", async () => {
    const directory = await tempRoot("fs-safe-data-url-");
    const entry = path.join(directory, "entry.mjs");
    const sourcePath = (name: string) => JSON.stringify(
      fileURLToPath(new URL("../src/" + name + ".ts", import.meta.url)).replaceAll("\\", "/"),
    );
    await writeFile(entry, [
      "export { copyRootFileSync } from " + sourcePath("copy-root-file-sync"),
      "export { configureFsSafeNative } from " + sourcePath("native-config"),
      "export { readFsSafeNativeStatus } from " + sourcePath("native-status"),
    ].join(";\n"));
    const { build } = await import("vite");
    const built = await build({
      configFile: false,
      logLevel: "silent",
      build: {
        ssr: true,
        write: false,
        target: "node22",
        rolldownOptions: { input: entry, external: /^node:/, output: { format: "es", codeSplitting: false } },
      },
    });
    const result = Array.isArray(built) ? built[0] : built;
    if (!result || !("output" in result)) throw new Error("expected an in-memory bundle");
    const [chunk] = result.output;
    if (result.output.length !== 1 || chunk?.type !== "chunk") throw new Error("expected one bundled chunk");
    expect(chunk.imports.every((name) => name.startsWith("node:"))).toBe(true);

    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { pathToFileURL } from 'node:url';
      try {
        const code = fs.readFileSync(0);
        const api = await import('data:text/javascript;base64,' + code.toString('base64'));
        api.configureFsSafeNative({ mode: 'auto' });
        assert.equal(api.readFsSafeNativeStatus().reason, 'not-probed');
        const rootPath = fs.realpathSync('.');
        const source = { rootPath, absolutePath: path.join(rootPath, 'file.txt') };
        const copy = (name) => api.copyRootFileSync({ source, destination: { rootPath, absolutePath: path.join(rootPath, name) } });
        fs.writeFileSync(source.absolutePath, 'contents');
        copy('copied.txt').close();
        assert.equal(fs.readFileSync('copied.txt', 'utf8'), 'contents');
        const expectedPackage = process.argv[1] || undefined;
        const status = api.readFsSafeNativeStatus();
        assert.equal(status.loaded, false);
        assert.equal(status.packageName, expectedPackage);
        assert.equal(status.reason, expectedPackage ? 'load-failed' : 'unsupported-target');
        assert.equal(status.packageVersion, undefined);
        api.configureFsSafeNative({ mode: 'require' });
        assert.throws(() => copy('required.txt'), { code: 'helper-unavailable' });
        assert.equal(fs.existsSync('required.txt'), false);
        assert.equal(api.readFsSafeNativeStatus({ probe: true }).reason, status.reason);

        fs.mkdirSync('dist');
        fs.writeFileSync('dist/app.mjs', code);
        const app = await import(pathToFileURL(path.resolve('dist/app.mjs')).href);
        app.configureFsSafeNative({ mode: 'off' });
        assert.equal(app.readFsSafeNativeStatus().reason, 'disabled');
        fs.writeFileSync('package.json', JSON.stringify({
          name: 'host-app', optionalDependencies: { [expectedPackage]: '1.2.3' },
        }));
        assert.equal(app.readFsSafeNativeStatus().packageVersion, undefined);
      } catch (error) {
        console.error(error.code, error.message.slice(0, 240));
        process.exitCode = 1;
      }
    `;
    const expectedPackage = getNativeFallbackDiagnostic().packageName ?? "";
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, "--", expectedPackage], {
      cwd: directory, input: chunk.code, encoding: "utf8", timeout: 20_000,
    });
    if (child.error) throw child.error;
    expect(child.status, child.stderr.trim()).toBe(0);
  }, 30_000);
});
