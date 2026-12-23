import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSecureTempRoot, type ResolveSecureTempRootOptions } from "../src/secure-temp-dir.js";
import { itPosix } from "./helpers/vitest.js";
import { tempError } from "./helpers/secure-temp-adapter.js";

const preferredDir = "/tmp/example";
const fallback = path.join("/var/fallback", "example-501");
const secureDirStat = () => ({
  isDirectory: () => true, isSymbolicLink: () => false, uid: 501, mode: 0o40700,
});

function legacyRoot() {
  const preferred = vi.fn(secureDirStat);
  const tmpdir = vi.fn(() => "/var/fallback");
  const mkdirSync = vi.fn();
  const accessSync = vi.fn();
  const warn = vi.fn();
  const resolve = () => resolveSecureTempRoot({
    preferredDir, tmpdir, mkdirSync, accessSync, warn,
    fallbackPrefix: "example", getuid: () => 501,
    lstatSync: target => target === preferredDir ? preferred() : secureDirStat(),
    unsafeFallbackLabel: "Example temp dir", warningPrefix: "[example]",
  });
  return { resolve, preferred, tmpdir, mkdirSync, accessSync, warn };
}

describe("resolveSecureTempRoot", () => {
  it.each(["", ".", "..", "../escape", "nested/escape", "nested\\escape", "C:escape", "bad\0name"])(
    "rejects a fallback prefix that is not one safe path segment: %j",
    (fallbackPrefix) => {
      const mkdirSync = vi.fn();
      expect(() => resolveSecureTempRoot({
        fallbackPrefix, getuid: () => 501, mkdirSync, tmpdir: () => "/var/fallback",
      })).toThrow(/fallback temp prefix/u);
      expect(mkdirSync).not.toHaveBeenCalled();
    },
  );

  it("prefers an existing secure preferred directory", () => {
    const f = legacyRoot();
    expect(f.resolve()).toBe(preferredDir);
    expect(f.tmpdir).not.toHaveBeenCalled();
  });

  itPosix("requires descriptor finalization after a legacy adapter creates the preferred directory", () => {
    const f = legacyRoot();
    f.preferred.mockImplementationOnce(() => { throw tempError("ENOENT"); });
    expect(f.resolve()).toBe(fallback);
    expect(f.accessSync).toHaveBeenCalledWith("/tmp", expect.any(Number));
    expect(f.mkdirSync).toHaveBeenCalledWith(preferredDir, { recursive: true, mode: 0o700 });
  });

  it("falls back to a uid-scoped secure temp directory", () => {
    const f = legacyRoot();
    f.preferred.mockImplementation(() => { throw tempError("ENOENT"); });
    f.accessSync.mockImplementation(target => {
      if (target === "/tmp") throw new Error("read-only");
    });
    expect(f.resolve()).toBe(fallback);
    expect(f.tmpdir).toHaveBeenCalled();
  });

  itPosix("requires a descriptor adapter to repair broad permissions", () => {
    const f = legacyRoot();
    f.preferred.mockReturnValue({ ...secureDirStat(), mode: 0o40777 });
    expect(f.resolve()).toBe(fallback);
    expect(f.warn).not.toHaveBeenCalled();
  });

  it("skips the preferred POSIX path on Windows when requested", () => {
    const winFallback = path.win32.join("C:\\Temp", "example-501");
    const result = resolveSecureTempRoot({
      preferredDir, platform: "win32", skipPreferredOnWindows: true,
      fallbackPrefix: "example", getuid: () => 501, tmpdir: () => "C:\\Temp",
      accessSync: vi.fn(), mkdirSync: vi.fn(), warn: vi.fn(),
      lstatSync: target => {
        if (target === preferredDir || target === winFallback) return secureDirStat();
        throw tempError("ENOENT");
      },
    });
    expect(result).toBe(winFallback);
  });
});

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const aliasError = { code: "invalid-path", details: { reason: "windows-path-alias" } };

function simulateHost(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
}

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platformDescriptor);
});

function expectAdmitted(expected: string, options: Pick<ResolveSecureTempRootOptions,
  "platform" | "preferredDir" | "tmpdir" | "skipPreferredOnWindows">) {
  const lstatSync = vi.fn(secureDirStat);
  const accessSync = vi.fn();
  const mkdirSync = vi.fn();
  const chmodSync = vi.spyOn(fs, "chmodSync");
  expect(resolveSecureTempRoot({
    fallbackPrefix: "fixture", getuid: () => 501, lstatSync, accessSync, mkdirSync, ...options,
  })).toBe(expected);
  expect(lstatSync).toHaveBeenCalledWith(expected);
  expect(accessSync).toHaveBeenCalledWith(expected, expect.any(Number));
  expect(mkdirSync).not.toHaveBeenCalled();
  expect(chmodSync).not.toHaveBeenCalled();
}

describe("secure temp host pathname admission", () => {
  it.each(["linux", "darwin"] as const)(
    "keeps Windows admission with a %s platform adapter before default or injected I/O",
    (platform) => {
      simulateHost("win32");
      const access = vi.spyOn(fs, "accessSync").mockImplementation(() => undefined);
      const chmod = vi.spyOn(fs, "chmodSync").mockImplementation(() => undefined);
      const lstat = vi.spyOn(fs, "lstatSync").mockReturnValue(secureDirStat() as fs.Stats);
      const mkdir = vi.spyOn(fs, "mkdirSync").mockReturnValue(undefined);

      for (const adapters of ["default", "injected"] as const) {
        for (const source of ["preferred", "fallback"] as const) {
          const options: ResolveSecureTempRootOptions = {
            fallbackPrefix: "fixture", getuid: () => 501, platform,
            preferredDir: source === "preferred" ? "C:\\Temp\\scope:alias" : undefined,
            tmpdir: () => source === "fallback" ? "C:\\Temp\\scope:alias" : "C:\\Temp",
            ...(adapters === "injected" ? {
              accessSync: (candidate, mode) => fs.accessSync(candidate, mode),
              lstatSync: candidate => fs.lstatSync(candidate),
              mkdirSync: (candidate, options) => { fs.mkdirSync(candidate, options); },
            } : {}),
          };

          expect(() => resolveSecureTempRoot(options), `${adapters} ${source}`)
            .toThrow(expect.objectContaining(aliasError));
          for (const operation of [access, chmod, lstat, mkdir]) {
            expect(operation).not.toHaveBeenCalled();
          }
        }
      }
    },
  );

  it("keeps platform selection separate from actual Windows admission", () => {
    simulateHost("win32");
    const preferredDir = "C:\\Temp\\preferred";
    const tmpdir = vi.fn(() => "C:\\Temp");
    expectAdmitted(preferredDir, { platform: "linux", skipPreferredOnWindows: true, preferredDir, tmpdir });
    expect(tmpdir).not.toHaveBeenCalled();
  });

  it.each(["linux", "darwin"] as const)(
    "preserves colon-bearing preferred and fallback paths on a %s host",
    (platform) => {
      simulateHost(platform);
      const base = "/tmp/scope:stable";
      for (const source of ["preferred", "fallback"] as const) {
        const preferredDir = source === "preferred" ? base : undefined;
        expectAdmitted(preferredDir ?? path.join(base, "fixture-501"), { preferredDir, tmpdir: () => base });
      }
    },
  );
});
