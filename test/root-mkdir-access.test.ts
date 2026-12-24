import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureFsSafeNative, getFsSafeNativeConfig, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { getNativeBinding, __resetNativeLoaderForTest, __setNativeLoaderForTest } from "../src/native.js";
import { NATIVE_NOREPLACE_UNSUPPORTED } from "../src/native-noreplace.js";
import { root } from "../src/root.js";
import { resolveWindowsSystemCommand } from "../src/windows-command.js";
import { encodePowerShellCommand } from "./helpers/windows-owner-oracle.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const temporary = useRealTempDirs();
const linux = ["linux", "android"].includes(process.platform);
const supportedParent = linux ? [os.tmpdir(), "/dev/shm"].find(candidate => {
  try {
    fs.accessSync(candidate, fs.constants.W_OK | fs.constants.X_OK);
    return [0xef53n, 0x58465342n, 0x9123683en, 0x01021994n].includes(fs.statfsSync(candidate, { bigint: true }).type);
  } catch { return false; }
}) : os.tmpdir();
if (process.env.FS_SAFE_DIRECTORY_ACL_PROOF === "1" && linux && !supportedParent) {
  throw new Error("directory ACL proof requires a writable ext, XFS, Btrfs, or tmpfs fixture");
}
async function tempRoot(prefix: string): Promise<string> {
  if (!supportedParent) return temporary.tempRoot(prefix);
  const directory = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(supportedParent, prefix)));
  temporary.tempDirs.push(directory);
  return directory;
}
const accessFrom = (path: string) => ({ path, exclusiveAccess: true as const });
const accessBinding = getNativeBinding();
const hasAccessHelper = typeof accessBinding?.copyDirectoryAccess === "function" &&
  typeof accessBinding.directoryAccessEquals === "function" && typeof accessBinding.renameNoReplace === "function";
const windowsAccess = process.platform === "win32" && hasAccessHelper;
if (process.env.FS_SAFE_DIRECTORY_NTFS_PROOF === "1" && !windowsAccess) {
  throw new Error("NTFS directory access proof requires Windows and the native directory access and no-replace helpers");
}
if (process.env.FS_SAFE_DIRECTORY_ACL_PROOF === "1" && linux && !hasAccessHelper) {
  throw new Error("directory ACL proof requires the native directory access and no-replace helpers");
}
const nativeAvailable = getFsSafeNativeConfig().mode === "require" || hasAccessHelper;
const supported = (linux || (process.platform === "darwin" && process.geteuid?.() === 0)) &&
  supportedParent !== undefined && nativeAvailable;
afterEach(() => { __resetFsSafeNativeConfigForTest(); __resetNativeLoaderForTest(); });

function access(pathname: string) {
  const { uid, gid, mode } = fs.statSync(pathname);
  return { uid, gid, mode: mode & 0o7777 };
}

it.each(["mkdir", "ensureRoot"] as const)("%s snapshots accessFrom and checks inherited private creation", async operation => {
  configureFsSafeNative({ mode: "off" });
  const directory = await tempRoot("fs-safe-directory-access-options-");
  const scoped = await root(directory);
  const run = (options: Parameters<typeof scoped.ensureRoot>[0]) =>
    operation === "mkdir" ? scoped.mkdir("parent/target", options) : scoped.ensureRoot(options);
  let reads = 0;
  await expect(run({
    get accessFrom() {
      if (++reads > 1) throw new Error("accessFrom read again");
      return accessFrom(".");
    },
  })).rejects.toMatchObject({ code: "helper-unavailable" });
  class PrivateMigration {
    get private() { return true; }
    accessFrom = accessFrom(".");
  }
  await expect(run(new PrivateMigration())).rejects.toThrow(TypeError);
  expect(fs.readdirSync(directory)).toEqual([]);
});

it("fails before creation when access preservation is unavailable", async () => {
  configureFsSafeNative({ mode: "off" });
  const directory = await tempRoot("fs-safe-directory-access-off-");
  const scoped = await root(directory);
  await expect(scoped.mkdir("target", { accessFrom: accessFrom(".") })).rejects.toMatchObject({ code: "helper-unavailable" });
  expect(fs.readdirSync(directory)).toEqual([]);
});

it.each(["absolute", "parent"] as const)("rejects %s access paths before creating parents", async kind => {
  const directory = await tempRoot("fs-safe-directory-access-path-");
  const scoped = await root(directory);
  fs.mkdirSync(path.join(directory, "source"));
  const invalid = kind === "absolute" ? (process.platform === "win32" ? "/source" : directory) : "source/..";
  const target = `${invalid}/nested/target`;
  const refusal = { code: "invalid-path" };
  await expect(scoped.mkdir(target)).rejects.toMatchObject(refusal);
  await expect(scoped.mkdir(target, { accessFrom: accessFrom(".") })).rejects.toMatchObject(refusal);
  await expect(scoped.mkdir("nested/target", { accessFrom: accessFrom(invalid) })).rejects.toMatchObject(refusal);
  await expect(scoped.ensureRoot({ accessFrom: accessFrom(invalid) })).rejects.toMatchObject(refusal);
  expect(fs.readdirSync(directory)).toEqual(["source"]);
});

it.runIf(hasAccessHelper)("keeps a literal tilde in both the parent and stage paths", async () => {
  const directory = await tempRoot("fs-safe-directory-access-literal-");
  const scoped = await root(directory);
  const parent = path.join(directory, "~");
  const stop = new Error("stop before copying access");
  let staged = false;
  await expect(scoped.mkdir("./~/target", {
    accessFrom: accessFrom("."),
    assertBeforeMutation() {
      if (staged || !fs.existsSync(parent) || !fs.readdirSync(parent).length) return;
      staged = true;
      throw stop;
    },
  })).rejects.toBe(stop);
  expect(fs.readdirSync(parent)).toEqual([]);
});

it("requires explicit caller-held exclusion before creating a directory", async () => {
  const directory = await tempRoot("fs-safe-directory-access-contract-");
  const scoped = await root(directory);
  await expect(Reflect.apply(scoped.mkdir, scoped, ["target", { accessFrom: { path: "." } }])).rejects.toThrow(TypeError);
  expect(fs.readdirSync(directory)).toEqual([]);
});

it.runIf(hasAccessHelper)("releases the pinned access source when destination admission fails", async () => {
  const directory = await tempRoot("fs-safe-directory-access-close-");
  fs.writeFileSync(path.join(directory, "target"), "kept");
  const scoped = await root(directory);
  const stat = fs.fstatSync;
  let source: number | undefined;
  using spy = vi.spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof stat>) => {
    if (args[0] === source) throw Object.assign(new Error("second stat failed"), { code: "EIO" });
    source ??= args[0];
    return stat(...args);
  }) as typeof stat);
  const failure = await scoped.mkdir("target", { accessFrom: accessFrom(".") }).catch(error => error);
  expect(source).toBeDefined();
  expect(() => stat(source!)).toThrow(expect.objectContaining({ code: "EBADF" }));
  expect(failure).toMatchObject({ code: "not-file" });
});

it.runIf(process.platform === "darwin" && process.geteuid?.() !== 0 && nativeAvailable)("rejects ambiguous unprivileged Darwin ownership", async () => {
  const directory = await tempRoot("fs-safe-directory-access-darwin-");
  const scoped = await root(directory);
  await expect(scoped.mkdir("target", { accessFrom: accessFrom(".") })).rejects.toMatchObject({ code: "helper-unavailable" });
  expect(fs.readdirSync(directory)).toEqual([]);
});

it.runIf(hasAccessHelper && (supported || process.platform === "win32"))(
  "settles the owned stage after directory permission setup is interrupted",
  async () => {
    const directory = await tempRoot("fs-safe-directory-access-cancel-");
    fs.mkdirSync(path.join(directory, "source"));
    const scoped = await root(directory);
    const binding = getNativeBinding()!;
    const revoked = new Error("revoked");
    let cancelled = false;
    __setNativeLoaderForTest(() => ({
      ...binding,
      copyDirectoryAccess(sourceFd, targetFd) {
        binding.copyDirectoryAccess!(sourceFd, targetFd);
        cancelled = true;
      },
    }));
    await expect(scoped.mkdir("target", {
      accessFrom: accessFrom("source"),
      assertBeforeMutation() { if (cancelled) throw revoked; },
    })).rejects.toBe(revoked);
    expect(cancelled).toBe(true);
    expect(fs.readdirSync(directory)).toEqual(["source"]);
  },
);

describe.skipIf(!supported)("Root.mkdir accessFrom", () => {
  it("requires atomic no-replace publication even in automatic native mode", async () => {
    const directory = await tempRoot("fs-safe-directory-access-noreplace-");
    fs.mkdirSync(path.join(directory, "source"));
    const binding = getNativeBinding()!;
    configureFsSafeNative({ mode: "auto" });
    __setNativeLoaderForTest(() => ({
      ...binding,
      renameNoReplace() {
        throw Object.assign(new Error("renameat2 RENAME_NOREPLACE: EINVAL"), { code: NATIVE_NOREPLACE_UNSUPPORTED });
      },
    }));
    const scoped = await root(directory);
    await expect(scoped.mkdir("target", { accessFrom: accessFrom("source") })).rejects.toMatchObject({ code: "helper-unavailable" });
    expect(fs.readdirSync(directory)).toEqual(["source"]);
  });

  it.each([".", "source"])("preserves directory access from %s without moving its contents", async source => {
    const directory = await tempRoot("fs-safe-directory-access-");
    const sourcePath = path.join(directory, source);
    if (source !== ".") fs.mkdirSync(sourcePath);
    fs.chmodSync(sourcePath, 0o2770);
    fs.writeFileSync(path.join(sourcePath, "original"), "kept");
    const scoped = await root(directory);
    await scoped.mkdir("target", { accessFrom: accessFrom(source) });
    expect(access(path.join(directory, "target"))).toEqual(access(sourcePath));
    expect(fs.readdirSync(path.join(directory, "target"))).toEqual([]);
    expect(fs.readFileSync(path.join(sourcePath, "original"), "utf8")).toBe("kept");
    await scoped.mkdir("target", { accessFrom: accessFrom(source) });
    expect(fs.readdirSync(directory).some(name => name.startsWith(".fs-safe-directory-"))).toBe(false);
  });

  it("preserves an existing destination with different access", async () => {
    const directory = await tempRoot("fs-safe-directory-access-existing-");
    fs.mkdirSync(path.join(directory, "source"), { mode: 0o700 });
    fs.mkdirSync(path.join(directory, "target"), { mode: 0o755 });
    fs.chmodSync(path.join(directory, "target"), 0o755);
    fs.writeFileSync(path.join(directory, "target", "sentinel"), "kept");
    const before = fs.statSync(path.join(directory, "target"));
    const scoped = await root(directory);
    await expect(scoped.mkdir("target", { accessFrom: accessFrom("source") })).rejects.toMatchObject({ code: "permission-unverified" });
    expect(fs.statSync(path.join(directory, "target")).ino).toBe(before.ino);
    expect(access(path.join(directory, "target")).mode).toBe(before.mode & 0o7777);
    expect(fs.readFileSync(path.join(directory, "target", "sentinel"), "utf8")).toBe("kept");
  });

  it("enforces destination denial and rejects source aliases", async () => {
    const directory = await tempRoot("fs-safe-directory-access-policy-");
    fs.mkdirSync(path.join(directory, "source"));
    fs.symlinkSync("source", path.join(directory, "alias"));
    const scoped = await root(directory, { denyMutations: { paths: [path.join(directory, "denied")] } });
    await expect(scoped.mkdir("denied", { accessFrom: accessFrom("source") })).rejects.toMatchObject({ code: "denied-path" });
    await expect(scoped.mkdir("target", { accessFrom: accessFrom("alias") })).rejects.toBeDefined();
    expect(fs.existsSync(path.join(directory, "target"))).toBe(false);
    expect(fs.existsSync(path.join(directory, "denied"))).toBe(false);
  });

  it("leaves a destination created during publication untouched", async () => {
    const directory = await tempRoot("fs-safe-directory-access-race-");
    fs.mkdirSync(path.join(directory, "source"), { mode: 0o700 });
    const scoped = await root(directory);
    let raced = false;
    await expect(scoped.mkdir("target", {
      accessFrom: accessFrom("source"),
      assertBeforeMutation() {
        if (raced || !fs.readdirSync(directory).some(name => name.startsWith(".fs-safe-directory-"))) return;
        raced = true;
        fs.mkdirSync(path.join(directory, "target"), { mode: 0o755 });
        fs.chmodSync(path.join(directory, "target"), 0o755);
        fs.writeFileSync(path.join(directory, "target", "sentinel"), "kept");
      },
    })).rejects.toMatchObject({ code: "permission-unverified" });
    expect(raced).toBe(true);
    expect(fs.readFileSync(path.join(directory, "target", "sentinel"), "utf8")).toBe("kept");
    expect(fs.readdirSync(directory).some(name => name.startsWith(".fs-safe-directory-"))).toBe(false);
  });

  it("cleans its empty stage if the source path moves", async () => {
    const directory = await tempRoot("fs-safe-directory-access-source-move-");
    fs.mkdirSync(path.join(directory, "source"));
    const scoped = await root(directory);
    let moved = false;
    await expect(scoped.mkdir("target", {
      accessFrom: accessFrom("source"),
      assertBeforeMutation() {
        if (moved || !fs.readdirSync(directory).some(name => name.startsWith(".fs-safe-directory-"))) return;
        moved = true;
        fs.renameSync(path.join(directory, "source"), path.join(directory, "saved"));
      },
    })).rejects.toBeDefined();
    expect(moved).toBe(true);
    expect(fs.readdirSync(directory)).toEqual(["saved"]);
  });

  it("does not publish a replacement for the prepared directory", async () => {
    const directory = await tempRoot("fs-safe-directory-access-payload-swap-");
    fs.mkdirSync(path.join(directory, "source"));
    fs.chmodSync(path.join(directory, "source"), 0o2770);
    const scoped = await root(directory);
    let replacement: string | undefined;
    await expect(scoped.mkdir("target", {
      accessFrom: accessFrom("source"),
      assertBeforeMutation() {
        if (replacement) return;
        const stage = fs.readdirSync(directory).find(name => name.startsWith(".fs-safe-directory-"));
        if (!stage) return;
        const payload = path.join(directory, stage);
        if (!fs.existsSync(payload) || access(payload).mode !== 0o2770) return;
        fs.renameSync(payload, path.join(directory, "saved-stage"));
        fs.mkdirSync(payload);
        fs.chmodSync(payload, 0o2770);
        fs.writeFileSync(path.join(payload, "sentinel"), "kept");
        replacement = payload;
      },
    })).rejects.toBeDefined();
    expect(replacement).toBeDefined();
    expect(fs.readFileSync(path.join(replacement!, "sentinel"), "utf8")).toBe("kept");
    expect(fs.existsSync(path.join(directory, "target"))).toBe(false);
  });

  it("publishes a read-only directory without needing write access to the directory", async () => {
    const directory = await tempRoot("fs-safe-directory-access-readonly-");
    fs.mkdirSync(path.join(directory, "source"));
    fs.chmodSync(path.join(directory, "source"), 0o555);
    const scoped = await root(directory);
    await scoped.mkdir("target", { accessFrom: accessFrom("source") });
    expect(access(path.join(directory, "target"))).toEqual(access(path.join(directory, "source")));
  });

  it.runIf(process.platform === "linux" && process.env.FS_SAFE_DIRECTORY_ACL_PROOF === "1")("preserves Linux access and default ACLs", async () => {
    const directory = await tempRoot("fs-safe-directory-access-acl-");
    const source = path.join(directory, "source");
    const target = path.join(directory, "target");
    fs.mkdirSync(source);
    execFileSync("setfacl", ["-m", "u:12345:rwx,d:u:12345:rwx", source]);
    const scoped = await root(directory);
    await scoped.mkdir("target", { accessFrom: accessFrom("source") });
    const acl = (pathname: string) => execFileSync("getfacl", ["-c", "-n", pathname], { encoding: "utf8" });
    expect(acl(target)).toBe(acl(source));
    expect(access(target)).toEqual(access(source));
    fs.mkdirSync(path.join(target, "child"));
    expect(acl(path.join(target, "child"))).toContain("user:12345:rwx");
  });

  it.runIf(process.platform === "linux" && process.env.FS_SAFE_DIRECTORY_ACL_PROOF === "1")("replaces an unrelated inherited ACL with the source policy", async () => {
    const directory = await tempRoot("fs-safe-directory-access-inherited-acl-");
    const source = path.join(directory, "source");
    const target = path.join(directory, "target");
    fs.mkdirSync(source);
    fs.chmodSync(source, 0o2770);
    execFileSync("setfacl", ["-m", "d:u:12345:rwx", directory]);
    const scoped = await root(directory);
    await scoped.mkdir("target", { accessFrom: accessFrom("source") });
    const acl = (pathname: string) => execFileSync("getfacl", ["-c", "-n", pathname], { encoding: "utf8" });
    expect(acl(target)).toBe(acl(source));
    expect(access(target)).toEqual(access(source));
  });
});

describe.runIf(windowsAccess)("local NTFS directory access", () => {
  async function descriptor(directory: string) {
    return execFileSync(resolveWindowsSystemCommand(String.raw`WindowsPowerShell\v1.0\powershell.exe`), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
      encodePowerShellCommand([
        "$ErrorActionPreference='Stop'",
        "$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')",
        "$sections=[Security.AccessControl.AccessControlSections]'Access,Owner,Group'",
        "$acl=[IO.Directory]::GetAccessControl($env:FS_SAFE_ACL_DIRECTORY,$sections)",
        "$acl.GetSecurityDescriptorSddlForm($sections)",
      ].join(";")),
    ], { encoding: "utf8", windowsHide: true, timeout: 30_000, env: { ...process.env, FS_SAFE_ACL_DIRECTORY: directory } }).trim();
  }

  it.each(["absent", "existing"] as const)("reports an unsupported filesystem for an %s target", async (kind) => {
    const directory = await tempRoot("fs-safe-directory-ntfs-unsupported-");
    const scoped = await root(directory);
    if (kind === "existing") fs.mkdirSync(path.join(directory, "target"));
    const binding = getNativeBinding()!;
    const unsupported = Object.assign(new Error("remote filesystem"), { code: "ENOTSUP" });
    __setNativeLoaderForTest(() => ({
      ...binding,
      inspectWindowsDirectory(pathname, requirePrivate) {
        if (pathname === directory && !requirePrivate) throw unsupported;
        return binding.inspectWindowsDirectory!(pathname, requirePrivate);
      },
      directoryAccessEquals() { throw unsupported; },
    }));
    await expect(scoped.mkdir("target", { accessFrom: accessFrom(".") })).rejects.toMatchObject({
      code: "helper-unavailable", cause: unsupported,
    });
    expect(fs.readdirSync(directory)).toEqual(kind === "existing" ? ["target"] : []);
  });

  it("retains a substituted stage whose creation receipt no longer matches", async () => {
    const directory = await tempRoot("fs-safe-directory-ntfs-receipt-");
    const scoped = await root(directory);
    fs.mkdirSync(path.join(directory, "source"));
    const binding = getNativeBinding()!;
    const parent = binding.inspectWindowsDirectory!(directory, false).identity;
    let replaced: string | undefined;
    __setNativeLoaderForTest(() => ({
      ...binding,
      inspectWindowsDirectory(pathname, requirePrivate) {
        const receipt = binding.inspectWindowsDirectory!(pathname, requirePrivate);
        if (!replaced && requirePrivate && path.basename(pathname).startsWith(".fs-safe-directory-")) {
          replaced = pathname;
          fs.renameSync(pathname, path.join(directory, "original-stage"));
          binding.createPrivateDirectoryWithParentIdentity!(pathname, parent);
          fs.writeFileSync(path.join(pathname, "kept"), "replacement");
        }
        return receipt;
      },
    }));
    await expect(scoped.mkdir("target", { accessFrom: accessFrom("source") })).rejects.toMatchObject({
      code: "helper-failed",
      details: { cleanup: "preserved" },
    });
    expect(replaced).toBeDefined();
    expect(fs.existsSync(path.join(directory, "target"))).toBe(false);
    expect(fs.readFileSync(path.join(replaced!, "kept"), "utf8")).toBe("replacement");
    expect(fs.readdirSync(path.join(directory, "original-stage"))).toEqual([]);
  });

  it("preserves inherited entries when the destination parent grants different access", async () => {
    const directory = await tempRoot("fs-safe-directory-ntfs-parents-");
    const scoped = await root(directory);
    const before = path.join(directory, "before");
    const after = path.join(directory, "after");
    fs.mkdirSync(before);
    fs.mkdirSync(after);
    const icacls = (pathname: string, ...args: string[]) => execFileSync(resolveWindowsSystemCommand("icacls.exe"), [pathname, ...args], { windowsHide: true, timeout: 30_000 });
    icacls(before, "/grant", "*S-1-2-0:(OI)(CI)(RX)");
    icacls(after, "/grant", "*S-1-5-6:(OI)(CI)(RX)");
    const source = path.join(before, "source");
    const target = path.join(after, "target");
    fs.mkdirSync(source);
    const expected = await descriptor(source);
    await scoped.mkdir("after/target", { accessFrom: accessFrom("before/source") });
    expect(await descriptor(target)).toBe(expected);
    expect(await descriptor(source)).toBe(expected);
    await scoped.mkdir("after/target", { accessFrom: accessFrom("before/source") });
  }, 45_000);

  it("retains publication and cleanup rights when the source denies deletion", async () => {
    const directory = await tempRoot("fs-safe-directory-ntfs-delete-");
    const scoped = await root(directory);
    const source = path.join(directory, "source");
    const target = path.join(directory, "target");
    fs.mkdirSync(source);
    const icacls = (pathname: string, ...args: string[]) => execFileSync(resolveWindowsSystemCommand("icacls.exe"), [pathname, ...args], { windowsHide: true, timeout: 30_000 });
    const principal = "*S-1-1-0";
    try {
      icacls(directory, "/deny", `${principal}:(DC)`);
      icacls(source, "/deny", `${principal}:(DE)`);
      const expected = await descriptor(source);
      await scoped.mkdir("target", { accessFrom: accessFrom("source") });
      expect(await descriptor(target)).toBe(expected);
      fs.mkdirSync(path.join(directory, "collision"));
      let raced = false;
      await expect(scoped.mkdir("blocked", {
        accessFrom: accessFrom("source"),
        assertBeforeMutation() {
          if (raced) return;
          const stage = fs.readdirSync(directory).find(name => name.startsWith(".fs-safe-directory-"));
          if (!stage) return;
          const acl = execFileSync(resolveWindowsSystemCommand("icacls.exe"), [path.join(directory, stage)], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
          if (!acl.includes("(DENY)")) return;
          raced = true;
          fs.renameSync(path.join(directory, "collision"), path.join(directory, "blocked"));
        },
      })).rejects.toMatchObject({ code: "permission-unverified" });
      expect(raced).toBe(true);
      expect(fs.readdirSync(directory).sort()).toEqual(["blocked", "source", "target"]);
    } finally {
      for (const name of ["source", "target", ...fs.readdirSync(directory).filter(name => name.startsWith(".fs-safe-directory-"))]) {
        const pathname = path.join(directory, name);
        if (fs.existsSync(pathname)) icacls(pathname, "/remove:d", principal);
      }
      icacls(directory, "/remove:d", principal);
    }
  }, 45_000);

  it.each(["inherited", "named", "protected"] as const)("preserves %s access and refuses an existing mismatch", async (policy) => {
    const directory = await tempRoot("fs-safe-directory-ntfs-");
    const scoped = await root(directory);
    const source = path.join(directory, "source");
    const target = path.join(directory, "target");
    fs.mkdirSync(source);
    const icacls = (pathname: string, ...args: string[]) => execFileSync(resolveWindowsSystemCommand("icacls.exe"), [pathname, ...args], { windowsHide: true, timeout: 30_000 });
    if (policy === "protected") icacls(source, "/inheritance:d");
    if (policy !== "inherited") icacls(source, "/grant", "*S-1-2-0:(OI)(CI)(RX)");
    fs.writeFileSync(path.join(source, "source.txt"), "source");
    const expected = await descriptor(source);
    await scoped.mkdir("target", { accessFrom: accessFrom("source") });
    expect(await descriptor(target)).toBe(expected);
    expect(fs.readdirSync(target)).toEqual([]);
    await scoped.mkdir("target", { accessFrom: accessFrom("source") });
    icacls(target, "/grant", "*S-1-5-6:(OI)(CI)(RX)");
    const differing = await descriptor(target);
    expect(differing).not.toBe(expected);
    await expect(scoped.mkdir("target", { accessFrom: accessFrom("source") })).rejects.toMatchObject({ code: "permission-unverified" });
    expect(await descriptor(target)).toBe(differing);
    expect(await descriptor(source)).toBe(expected);
    expect(fs.readFileSync(path.join(source, "source.txt"), "utf8")).toBe("source");
  }, 45_000);
});
