import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __resetFsSafeNativeConfigForTest, configureFsSafeNative } from "../src/native-config.js";
import { __resetNativeLoaderForTest, getNativeBinding, getNativeFallbackDiagnostic } from "../src/native.js";

const mocked = vi.hoisted(() => ({ load: vi.fn(), resolve: vi.fn() }));
vi.mock("node:module", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:module")>();
  return {
    ...original,
    createRequire: (url: string) => {
      const actual = original.createRequire(url);
      return Object.assign((name: string) => name === "../package.json" ? actual(name) : mocked.load(name), {
        resolve: mocked.resolve,
      });
    },
  };
});
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;
const packageName = "@openclaw/fs-safe-win32-x64-msvc";

beforeEach(() => {
  __resetNativeLoaderForTest();
  configureFsSafeNative({ mode: "auto" });
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "arch", { value: "x64" });
});
afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  Object.defineProperty(process, "arch", originalArch);
  vi.restoreAllMocks();
  vi.resetAllMocks();
  __resetNativeLoaderForTest();
  __resetFsSafeNativeConfigForTest();
});

it.each([
  { name: "selected package", requested: packageName, resolved: false, reason: "package-missing", probes: 1 },
  { name: "nested dependency", requested: "nested-dependency", resolved: true, reason: "load-failed", probes: 0 },
  { name: "self reference inside a resolved package", requested: packageName, resolved: true, reason: "load-failed", probes: 1 },
])("distinguishes a missing $name through the real loader", ({ requested, resolved, reason, probes }) => {
  const failure = Object.assign(new Error(`Cannot find module '${requested}'\nRequire stack:\n/private/secret`), { code: "MODULE_NOT_FOUND" });
  mocked.load.mockImplementation(() => { throw failure; });
  mocked.resolve.mockImplementation(() => { if (resolved) return "installed"; throw failure; });
  expect(getNativeBinding()).toBeUndefined();
  expect(getNativeFallbackDiagnostic()).toMatchObject({ reason, packageName });
  expect(mocked.load).toHaveBeenCalledExactlyOnceWith(packageName);
  expect(mocked.resolve).toHaveBeenCalledTimes(probes);
  configureFsSafeNative({ mode: "require" });
  expect(() => getNativeBinding()).toThrow(expect.objectContaining({
    code: "helper-unavailable", message: "native fs-safe helper is unavailable", cause: failure,
  }));
  expect(mocked.load).toHaveBeenCalledOnce();
});

it("reports the unsupported Linux target with its detected libc without resolving a package", () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  Object.defineProperty(process, "arch", { value: "riscv64" });
  const report = vi.spyOn(process.report, "getReport").mockReturnValue({ header: { glibcVersionRuntime: "2.39" } } as never);
  expect(getNativeBinding()).toBeUndefined();
  expect(getNativeFallbackDiagnostic()).toEqual({
    reason: "unsupported-target", target: "linux-riscv64-gnu", packageName: undefined, packageVersion: undefined,
  });
  getNativeFallbackDiagnostic();
  expect(report).toHaveBeenCalledOnce();
  expect(mocked.load).not.toHaveBeenCalled();
  expect(mocked.resolve).not.toHaveBeenCalled();
});

it.each(["missing", "unloadable"])("falls back cleanly when the Android package is %s", (kind) => {
  Object.defineProperty(process, "platform", { value: "android" });
  Object.defineProperty(process, "arch", { value: "arm64" });
  const androidPackage = "@openclaw/fs-safe-android-arm64";
  const failure = Object.assign(new Error(kind === "missing"
    ? `Cannot find module '${androidPackage}'` : "dlopen failed"), {
    code: kind === "missing" ? "MODULE_NOT_FOUND" : "ERR_DLOPEN_FAILED",
  });
  mocked.load.mockImplementation(() => { throw failure; });
  mocked.resolve.mockImplementation(() => { if (kind === "missing") throw failure; return "installed"; });
  expect(getNativeBinding()).toBeUndefined();
  expect(getNativeFallbackDiagnostic()).toMatchObject({
    reason: kind === "missing" ? "package-missing" : "load-failed",
    target: "android-arm64", packageName: androidPackage,
  });
  expect(mocked.load).toHaveBeenCalledExactlyOnceWith(androidPackage);
  configureFsSafeNative({ mode: "require" });
  expect(() => getNativeBinding()).toThrow(expect.objectContaining({ code: "helper-unavailable", cause: failure }));
});

it.each([
  ["arm64", "MODULE_NOT_FOUND", "is missing"],
  ["x64", "ERR_DLOPEN_FAILED", "failed to load"],
])("explains a Darwin %s package failure without exposing loader text", async (arch, code, reason) => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  Object.defineProperty(process, "arch", { value: arch });
  const selected = `@openclaw/fs-safe-darwin-${arch}`;
  const failure = Object.assign(new Error(`Cannot find module '${selected}'\n/private/secret`), { code });
  mocked.load.mockImplementation(() => { throw failure; });
  mocked.resolve.mockImplementation(() => { throw failure; });
  const { resolveCreationPermissions } = await import("../src/creation-boundary.js");
  const { assertCopyLinkAvailable } = await import("../src/copy-link.js");
  for (const check of [() => resolveCreationPermissions({ private: true }, true), assertCopyLinkAvailable]) {
    let error: unknown;
    try { check(); } catch (caught) { error = caught; }
    if (!(error instanceof Error)) throw new Error("expected native admission to fail");
    expect(error).toMatchObject({ code: "helper-unavailable" });
    expect(error.message).toContain(selected);
    expect(error.message).toContain(reason);
    if (code === "MODULE_NOT_FOUND") {
      expect(error.message).toContain("Node.js 22");
      expect(error.message).toContain("npm --include=optional");
    } else {
      expect(error.message).toContain("OS code-integrity policy");
      expect(error.message).not.toContain("npm --include=optional");
    }
    expect(error.message).not.toContain("/private/secret");
  }
  expect(mocked.load).toHaveBeenCalledExactlyOnceWith(selected);
  configureFsSafeNative({ mode: "off" });
  expect(() => resolveCreationPermissions({ private: true }, true)).toThrow(expect.objectContaining({
    code: "helper-unavailable", message: expect.not.stringContaining("Reinstall"),
  }));
});
