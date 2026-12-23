import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import syncFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errno } from "./helpers/errno.js";
import { expectFsSafeError } from "./helpers/security.js";
import { itPosix, itWin32, useTempDirs } from "./helpers/vitest.js";
import {
  appendRegularFile,
  appendRegularFileSync,
  readRegularFile,
  readRegularFileSync,
} from "../src/regular-file.js";
import {
  tempWorkspace,
  tempWorkspaceSync,
  withTempWorkspace,
  withTempWorkspaceSync,
} from "../src/private-temp-workspace.js";
import {
  assertNoSymlinkParents,
  assertNoSymlinkParentsSync,
} from "../src/symlink-parents.js";
import { pathScope } from "../src/root-paths.js";
import { replaceFileAtomic, replaceFileAtomicSync } from "../src/replace-file.js";
import { writeSiblingTempFile } from "../src/sibling-temp.js";
import { acquireFileLock, createFileLockManager, withFileLock } from "../src/file-lock.js";
import { fileStore, fileStoreSync } from "../src/file-store.js";
import { jsonStore } from "../src/json-store.js";
import {
  __resetFsSafeNativeConfigForTest,
  configureFsSafeNative,
} from "../src/native-config.js";
import {
  formatPermissionDetail,
  formatPermissionRemediation,
  inspectPathPermissions,
  modeBits,
} from "../src/permissions.js";
import {
  createIcaclsResetCommand,
  formatIcaclsResetCommand,
  formatWindowsAclSummary,
  inspectWindowsAcl,
  parseIcaclsOutput,
  resolveWindowsUserPrincipal,
  summarizeWindowsAcl,
} from "../src/permissions-windows.js";
import { readSecureFile } from "../src/secure-file.js";
import {
  walkDirectory,
  walkDirectorySync,
  type WalkDirectoryResult,
} from "../src/walk.js";

const { tempRoot } = useTempDirs();
let root: string;
const execFileAsync = promisify(execFile);

function windowsAclOutput(sids: string[] = ["S-1-5-21-42"], overrides: Record<string, unknown> = {}) {
  return { stdout: JSON.stringify({ ownerSid: "S-1-5-21-42", currentUserSid: "S-1-5-21-42", remote: false,
    complete: true, daclPresent: true, aces: sids.map(sid => ({ sid, mask: 0x001f01ff, deny: false, inheritOnly: false })),
    ...overrides }), stderr: "" };
}

function useWindowsPermissionFallback(): void {
  configureFsSafeNative({ mode: "off" });
}

async function secureWindowsTestFile(filePath: string): Promise<void> {
  const username = os.userInfo().username;
  const commandEnv = { SystemRoot: process.env.SystemRoot };
  const userInfo = () => ({ username });
  const principal = resolveWindowsUserPrincipal(commandEnv, userInfo);
  const reset = createIcaclsResetCommand(filePath, {
    isDir: false,
    env: commandEnv,
    userInfo,
  });
  if (!principal || !reset) {
    throw new Error("Windows test principal could not be resolved");
  }
  await execFileAsync(reset.command, [filePath, "/setowner", principal], { windowsHide: true });
  await execFileAsync(reset.command, reset.args, { windowsHide: true });
}

beforeEach(async () => {
  root = await tempRoot("fs-safe-new-");
});

afterEach(() => __resetFsSafeNativeConfigForTest());

describe("private temp workspaces", () => {
  it("writes private files and removes the workspace", async () => {
    let workspaceDir = "";
    const content = await withTempWorkspace({ rootDir: root, prefix: "work-" }, async (tmp) => {
      workspaceDir = tmp.dir;
      const filePath = await tmp.write("input.txt", "hello");
      expect(await fs.readFile(filePath, "utf8")).toBe("hello");
      return await tmp.read("input.txt");
    });

    expect(content.toString("utf8")).toBe("hello");
    await expect(fs.stat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects path-like file names", async () => {
    await using tmp = await tempWorkspace({ rootDir: root, prefix: "work-" });
    await expect(tmp.write("../escape.txt", "nope")).rejects.toThrow(/Invalid/);
  });

  it("supports sync temp workspaces", async () => {
    let workspaceDir = "";
    const result = withTempWorkspaceSync({ rootDir: root, prefix: "sync-" }, (tmp) => {
      workspaceDir = tmp.dir;
      const filePath = tmp.write("input.txt", "hello");
      expect(tmp.read("input.txt").toString("utf8")).toBe("hello");
      return filePath;
    });
    expect(path.basename(result)).toBe("input.txt");
    await expect(fs.stat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });

    using tmp = tempWorkspaceSync({ rootDir: root, prefix: "sync-" });
    expect(tmp.write("again.txt", "ok")).toContain("again.txt");
  });

  it("supports the compact tempWorkspace factory and await using cleanup", async () => {
    let workspaceDir = "";
    {
      await using tmp = await tempWorkspace({ rootDir: root, prefix: "compact-" });
      workspaceDir = tmp.dir;
      const filePath = await tmp.write("input.txt", "hello");
      expect(filePath).toBe(tmp.path("input.txt"));
      await tmp.store.json<{ ok: boolean }>("state.json").write({ ok: true });
      await expect(tmp.store.readJson("state.json")).resolves.toEqual({ ok: true });
    }

    await expect(fs.stat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes JSON and copies files through temp workspace helpers", async () => {
    await using tmp = await tempWorkspace({ rootDir: root, prefix: "helpers-" });
    const source = path.join(root, "source.txt");
    await fs.writeFile(source, "copied", "utf8");

    expect(await fs.readFile(await tmp.writeText("text.txt", "hello"), "utf8")).toBe("hello");
    expect(JSON.parse(await fs.readFile(await tmp.writeJson("state.json", { ok: true }), "utf8")))
      .toEqual({ ok: true });
    expect(await fs.readFile(await tmp.copyIn("copy.txt", source), "utf8")).toBe("copied");
  });
});

describe("file store", () => {
  itPosix("writes, reads, copies, and prunes files under the store root", async () => {
    const store = fileStore({ rootDir: root, maxBytes: 1024 });
    await store.write("media/a.txt", "hello");
    await expect(store.readBytes("media/a.txt")).resolves.toEqual(Buffer.from("hello"));
    await expect(store.readText("media/a.txt")).resolves.toBe("hello");
    await store.writeJson("media/state.json", { ok: true });
    await expect(store.readJson("media/state.json")).resolves.toEqual({ ok: true });

    const source = path.join(root, "source.bin");
    await fs.writeFile(source, "source", "utf8");
    await store.copyIn("media/b.txt", source);
    await expect(store.readBytes("media/b.txt")).resolves.toEqual(Buffer.from("source"));

    await fs.utimes(store.path("media/a.txt"), new Date(0), new Date(0));
    await store.pruneExpired({ ttlMs: 1, recursive: true, pruneEmptyDirs: true });
    await expect(store.exists("media/a.txt")).resolves.toBe(false);
  });

  it("rejects escaped paths and size limit violations", async () => {
    const store = fileStore({ rootDir: root, maxBytes: 3 });
    await expect(store.write("../escape.txt", "nope")).rejects.toThrow();
    await expectFsSafeError(store.write("too-large.txt", "four"), "too-large");
  });
});

describe("json store", () => {
  it("reads fallback, writes atomically, and updates under a lock", async () => {
    const filePath = path.join(root, "state", "store.json");
    const store = fileStore({ rootDir: path.dirname(filePath), private: true }).json<{
      count: number;
    }>(path.basename(filePath), {
      lock: true,
    });

    await expect(store.read()).resolves.toBeUndefined();
    await expect(store.readOr({ count: 10 })).resolves.toEqual({ count: 10 });
    await expect(store.readRequired()).rejects.toMatchObject({ code: "not-found" });
    await store.updateOr({ count: 0 }, (current) => ({ count: current.count + 1 }));
    await expect(store.read()).resolves.toEqual({ count: 1 });
    await expect(store.readRequired()).resolves.toEqual({ count: 1 });

    const strictStore = jsonStore<{ count: number }>({ filePath: path.join(root, "missing.json") });
    await expect(strictStore.read()).resolves.toBeUndefined();
    await expect(strictStore.readOr({ count: 2 })).resolves.toEqual({ count: 2 });
  });
});

describe("secure file reads", () => {
  itPosix("reads from a validated file handle", async () => {
    const filePath = path.join(root, "secret.json");
    await fs.writeFile(filePath, '{"token":"ok"}', { mode: 0o600 });
    await fs.chmod(filePath, 0o600).catch(() => undefined);

    const result = await readSecureFile({
      filePath,
      label: "test secret",
      io: { maxBytes: 1024 },
    });

    expect(result.buffer.toString("utf8")).toBe('{"token":"ok"}');
    expect(result.realPath).toBe(await fs.realpath(filePath));
  });

  itWin32.each(["ascii", "café-日本"])("reads through descriptor commands at %s Windows paths", async (name) => {
    useWindowsPermissionFallback();
    const parent = path.join(root, name);
    await fs.mkdir(parent);
    const filePath = path.join(parent, name + ".json");
    await fs.writeFile(filePath, '{"token":"ok"}', { mode: 0o600 });
    await secureWindowsTestFile(filePath);

    await expect(readSecureFile({
      filePath,
      label: "test secret",
      io: { maxBytes: 1024 },
    })).resolves.toMatchObject({ buffer: Buffer.from('{"token":"ok"}'), permissions: { source: "windows-acl", ownerTrusted: true } });
    await expect(inspectWindowsAcl(filePath)).resolves.toMatchObject({ ok: true, untrustedWorld: [], untrustedGroup: [] });
    await expect(inspectPathPermissions(parent)).resolves.toMatchObject({ source: "windows-acl" });
  }, 60_000);

  itWin32("reads an extended-length path through descriptor commands", async () => {
    useWindowsPermissionFallback();
    const filePath = path.join(root, "extended-secret.json");
    await fs.writeFile(filePath, '{"token":"ok"}', { mode: 0o600 });
    await secureWindowsTestFile(filePath);
    const extendedPath = `\\\\?\\${path.resolve(filePath)}`;

    await expect(readSecureFile({
      filePath: extendedPath,
      label: "extended-path secret",
      io: { maxBytes: 1024 },
    })).resolves.toMatchObject({ buffer: Buffer.from('{"token":"ok"}'), permissions: { source: "windows-acl", ownerTrusted: true } });
  }, 60_000);

  it("rejects symlinks and files outside trusted dirs", async () => {
    const trusted = path.join(root, "trusted");
    const outside = path.join(root, "outside");
    await fs.mkdir(trusted);
    await fs.mkdir(outside);
    const trustedFile = path.join(trusted, "secret.txt");
    const outsideFile = path.join(outside, "secret.txt");
    const link = path.join(trusted, "link.txt");
    await fs.writeFile(trustedFile, "ok", { mode: 0o600 });
    await fs.writeFile(outsideFile, "no", { mode: 0o600 });
    await fs.symlink(outsideFile, link);

    await expect(readSecureFile({ filePath: link })).rejects.toMatchObject({ code: "symlink" });
    await expectFsSafeError(readSecureFile({ filePath: outsideFile, trust: { trustedDirs: [trusted] } }), "outside-workspace");
  });

  it("rejects network paths unless explicitly trusted", async () => {
    await expectFsSafeError(readSecureFile({ filePath: String.raw`\\server\share\secret.txt` }), "invalid-path");
  });

  itPosix("rejects overly broad POSIX permissions", async () => {
    const filePath = path.join(root, "too-open.txt");
    await fs.writeFile(filePath, "secret", { mode: 0o644 });
    await fs.chmod(filePath, 0o644);

    await expectFsSafeError(readSecureFile({ filePath }), "insecure-permissions");
  });

  it("covers symlink, directory, size, and trusted-dir secure read branches", async () => {
    const target = path.join(root, "target.txt");
    const link = path.join(root, "link.txt");
    const outsideTrusted = path.join(root, "outside-trusted");
    await fs.writeFile(target, "secret", { mode: 0o600 });
    await fs.symlink(target, link);
    await fs.mkdir(outsideTrusted);

    await expectFsSafeError(readSecureFile({ filePath: "relative.txt" }), "invalid-path");
    await expect(readSecureFile({ filePath: root })).rejects.toMatchObject({ code: "not-file" });
    await expectFsSafeError(readSecureFile({
        filePath: link,
        trust: { allowSymlink: true, trustedDirs: [outsideTrusted] },
        permissions: { allowInsecure: true },
      }), "outside-workspace");

    const result = await readSecureFile({
      filePath: link,
      trust: { allowSymlink: true, trustedDirs: [root] },
      permissions: { allowInsecure: true },
      io: { maxBytes: 100, timeoutMs: 1000 },
    });
    expect(result.buffer.toString("utf8")).toBe("secret");

    await expectFsSafeError(readSecureFile({
        filePath: target,
        permissions: { allowInsecure: true },
        io: { maxBytes: 2 },
      }), "too-large");
  });

  itPosix("uses structured ACL facts for simulated Windows secure reads", async () => {
    useWindowsPermissionFallback();
    const filePath = path.join(root, "windows-secret.txt");
    await fs.writeFile(filePath, "secret");
    const exec = vi.fn(async () => windowsAclOutput());
    await expect(readSecureFile({ filePath, inject: { platform: "win32", exec } }))
      .resolves.toMatchObject({ buffer: Buffer.from("secret"), permissions: { source: "windows-acl", ownerTrusted: true } });
    expect(exec).toHaveBeenCalledTimes(1);
    await expectFsSafeError(readSecureFile({ filePath, inject: { platform: "win32", exec: async () => windowsAclOutput(["S-1-1-0"]) } }), "insecure-permissions");
    await expectFsSafeError(readSecureFile({ filePath, inject: { platform: "win32", exec: async () => windowsAclOutput([], { ownerSid: "S-1-5-21-999" }) } }), "not-owned");
    await expectFsSafeError(readSecureFile({ filePath, inject: { platform: "win32", exec: async () => { throw new Error("owner query failed"); } } }), "permission-unverified");
  });

  it("parses icacls output into ACL entries", () => {
    const entries = parseIcaclsOutput(
      String.raw`C:\Users\me\secret.txt *S-1-5-18:(F)
                                *S-1-1-0:(R)`,
      String.raw`C:\Users\me\secret.txt`,
    );

    expect(entries).toMatchObject([
      { principal: "*S-1-5-18", canWrite: true },
      { principal: "*S-1-1-0", canRead: true },
    ]);
  });

  it.each([
    { SystemRoot: "D:\\Windows" },
    { SystemRoot: ".\\fake-root", WINDIR: "E:\\Windows" },
    { systemroot: "D:\\Windows" },
    { SystemRoot: "D:\\Windows" + "/".repeat(10_000) },
  ])("uses the packaged owner helper independently of environment command discovery", async env => {
    const target = "C:\\fixture\\é-';$value.txt";
    const exec = vi.fn(async (_command: string, _args: string[]) => windowsAclOutput());
    await expect(inspectWindowsAcl(target, { env, exec })).resolves.toMatchObject({ ok: true });
    expect(exec).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/windows-security-helper\.exe$/), ["owner", target],
    );
  });

  it("covers permission formatting and ACL classification helpers", async () => {
    const missing = await inspectPathPermissions(path.join(root, "missing.txt"));
    expect(missing.ok).toBe(false);

    const target = path.join(root, "acl-target.txt");
    const link = path.join(root, "acl-link.txt");
    await fs.writeFile(target, "ok", { mode: 0o640 });
    await fs.symlink(target, link);
    const posix = await inspectPathPermissions(link, { platform: "linux" });
    expect(posix.isSymlink).toBe(true);
    expect(formatPermissionDetail(target, posix)).toContain("mode=");
    expect(
      formatPermissionRemediation({
        targetPath: "/tmp/acl-target.txt",
        perms: posix,
        isDir: false,
        posixMode: 0o600,
      }),
    ).toBe("chmod 600 /tmp/acl-target.txt");

    const entries = parseIcaclsOutput(
      [
        `"C:\\Secrets\\token.txt" DOMAIN\\me:(F)`,
        "Everyone:(R)",
        "BUILTIN\\Users:(M)",
        "*S-1-5-21-123:(R)",
        "Denied:(DENY)(F)",
        "Successfully processed 1 files; Failed processing 0 files",
      ].join("\n"),
      String.raw`C:\Secrets\token.txt`,
    );
    const summary = summarizeWindowsAcl(entries, {
      USERDOMAIN: "DOMAIN",
      USERNAME: "me",
      USERSID: "S-1-5-21-999",
    });
    expect(summary.trusted.map((entry) => entry.principal)).toContain("DOMAIN\\me");
    expect(summary.untrustedWorld.some((entry) => entry.principal === "Everyone")).toBe(true);
    expect(summary.untrustedGroup.some((entry) => entry.principal === "*S-1-5-21-123")).toBe(true);
    expect(formatWindowsAclSummary({ ok: true, entries, ...summary })).toContain("Everyone");
    expect(formatWindowsAclSummary({ ok: false, entries: [], trusted: [], untrustedWorld: [], untrustedGroup: [] }))
      .toBe("unknown");
    expect(resolveWindowsUserPrincipal({ USERDOMAIN: "DOMAIN", USERNAME: "me" })).toBe(
      "DOMAIN\\me",
    );
    expect(resolveWindowsUserPrincipal({}, () => ({ username: "fallback" }))).toBe("fallback");
    expect(createIcaclsResetCommand(target, { isDir: true, userInfo: () => ({}) })).toBeNull();
    expect(
      formatIcaclsResetCommand(String.raw`C:\Secrets\token.txt`, {
        isDir: true,
        env: { SystemRoot: "D:\\Windows", USERNAME: "me" },
      }),
    ).toContain('"me:(OI)(CI)F"');
    expect(modeBits(0o100777)).toBe(0o777);
  });

  it("classifies broad Windows SID principals as world-equivalent", () => {
    const principals = [
      "*S-1-5-7",
      "*S-1-5-32-546",
      "*S-1-5-4",
      "*S-1-2-0",
      "*S-1-5-2",
      "NT AUTHORITY\\ANONYMOUS LOGON",
      "BUILTIN\\Guests",
    ];
    const entries = principals.map((principal) => ({
      principal,
      rights: ["R"],
      rawRights: "(R)",
      canRead: true,
      canWrite: false,
    }));

    const summary = summarizeWindowsAcl(entries, { USERSID: "S-1-5-7" });
    expect(summary.untrustedWorld.map((entry) => entry.principal)).toEqual(principals);
    expect(summary.trusted).toEqual([]);
    expect(summary.untrustedGroup).toEqual([]);
  });

  async function ownerFixture() {
    useWindowsPermissionFallback();
    const target = path.join(root, "owner.txt");
    await fs.writeFile(target, "ordinary");
    return target;
  }

  it.each(["S-1-5-21-42", "S-1-5-18", "S-1-5-32-544"])("trusts supported local owner %s without another query", async ownerSid => {
    const target = await ownerFixture();
    const exec = vi.fn(async () => windowsAclOutput([], { ownerSid }));
    await expect(inspectPathPermissions(target, { platform: "win32", exec })).resolves.toMatchObject({ source: "windows-acl", ownerSid: ownerSid.toLowerCase(), ownerTrusted: true });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ ownerSid: "S-1-5-21-999" }, false],
    [{ ownerSid: "S-1-5-32-544", remote: true }, false],
  ])("does not trust a foreign or remote owner", async (facts, ownerTrusted) => {
    const target = await ownerFixture();
    await expect(inspectPathPermissions(target, { platform: "win32", exec: async () => windowsAclOutput([], facts) }))
      .resolves.toMatchObject({ source: "windows-acl", ownerTrusted });
  });

  it("classifies canonical ACL SIDs without trusting environment account names", async () => {
    const exec = vi.fn(async () => windowsAclOutput(["S-1-5-21-42", "S-1-5-21-999", "S-1-1-0"]));
    const result = await inspectWindowsAcl("C:\\fixture", { exec, env: { USERNAME: "other", USERSID: "S-1-5-21-999" } });
    expect(result.ok).toBe(true);
    expect(result.trusted).toMatchObject([{ sid: "s-1-5-21-42" }]);
    expect(result.untrustedGroup).toMatchObject([{ sid: "s-1-5-21-999", canWrite: true }]);
    expect(result.untrustedWorld).toMatchObject([{ sid: "s-1-1-0", canRead: true }]);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("keeps broad SID grants world-equivalent even when supplied as the current user", async () => {
    const result = await inspectWindowsAcl("C:\\fixture", { exec: async () => windowsAclOutput(["S-1-5-7"], { ownerSid: "S-1-5-7", currentUserSid: "S-1-5-7" }) });
    expect(result.untrustedWorld).toMatchObject([{ sid: "s-1-5-7", canWrite: true }]);
    expect(result.trusted).toEqual([]);
  });

  it("leaves failed owner queries unverified and retains the original reason", async () => {
    const target = await ownerFixture();
    const exec = vi.fn(async () => { throw new Error("owner lookup failed"); });
    await expect(inspectPathPermissions(target, { platform: "win32", exec })).resolves.toMatchObject({ source: "unknown", ownerError: "Error: owner lookup failed", error: expect.stringContaining("Windows owner inspection failed") });
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

describe("directory walking", () => {
  it("keeps the legacy result shape source-compatible", () => {
    const result: WalkDirectoryResult = {
      entries: [],
      scannedEntryCount: 0,
      truncated: false,
    };

    expect(result.failedDirs).toBeUndefined();
  });

  it("walks bounded trees and reports truncation", async () => {
    await fs.mkdir(path.join(root, "a", "b"), { recursive: true });
    await fs.writeFile(path.join(root, "a", "one.txt"), "1");
    await fs.writeFile(path.join(root, "a", "b", "two.txt"), "2");

    const shallow = walkDirectorySync(root, { maxDepth: 1 });
    expect(shallow.entries.map((entry) => entry.relativePath)).toEqual(["a"]);

    const files = await walkDirectory(root, {
      include: (entry) => entry.kind === "file",
    });
    expect(files.entries.map((entry) => entry.relativePath).sort()).toEqual([
      path.join("a", "b", "two.txt"),
      path.join("a", "one.txt"),
    ]);

    const truncated = walkDirectorySync(root, { maxEntries: 1 });
    expect(truncated.truncated).toBe(true);
    expect(truncated.scannedEntryCount).toBe(1);
  });

  itPosix("does not recurse forever through followed symlink cycles", async () => {
    await fs.mkdir(path.join(root, "a"), { recursive: true });
    await fs.writeFile(path.join(root, "a", "file.txt"), "1");
    await fs.symlink(root, path.join(root, "a", "loop"));

    const scan = await walkDirectory(root, { symlinks: "follow" });
    expect(scan.truncated).toBe(false);
    expect(scan.entries.map((entry) => entry.relativePath).sort()).toEqual([
      "a",
      path.join("a", "file.txt"),
      path.join("a", "loop"),
    ]);
  });

  it.each([walkDirectory, walkDirectorySync])(
    "preserves literal descendant names relative to a followed walk root (%#)",
    async (walk) => {
      const scanRoot = path.join(root, "scan");
      const target = path.join(root, "target");
      const nested = process.platform === "win32" ? "café-日本" : "café-日本\\literal";
      await fs.mkdir(scanRoot);
      await fs.mkdir(path.join(target, nested), { recursive: true });
      await fs.writeFile(path.join(target, nested, "value.txt"), "value");
      await fs.symlink(target, path.join(scanRoot, "alias"), process.platform === "win32" ? "junction" : "dir");

      const scan = await walk(scanRoot, { symlinks: "follow" });
      expect(scan.failedDirs).toEqual([]);
      expect(scan.entries.map(entry => ({ relativePath: entry.relativePath, depth: entry.depth }))).toEqual([
        { relativePath: "alias", depth: 1 },
        { relativePath: path.join("alias", nested), depth: 2 },
        { relativePath: path.join("alias", nested, "value.txt"), depth: 3 },
      ]);
    },
  );

  it("leaves failedDirs empty when every directory is readable", async () => {
    await fs.mkdir(path.join(root, "a", "b"), { recursive: true });
    await fs.writeFile(path.join(root, "a", "one.txt"), "1");

    expect((await walkDirectory(root)).failedDirs).toEqual([]);
    expect(walkDirectorySync(root).failedDirs).toEqual([]);
  });

  itPosix.each([
    ["async", walkDirectory],
    ["sync", walkDirectorySync],
  ] as const)("reports an unreadable subtree without dropping readable siblings (%s)", async (_kind, walk) => {
    await fs.mkdir(path.join(root, "readable"), { recursive: true });
    await fs.writeFile(path.join(root, "readable", "ok.txt"), "1");
    const blocked = path.join(root, "blocked");
    await fs.mkdir(blocked, { recursive: true });
    await fs.writeFile(path.join(blocked, "hidden.txt"), "secret");
    await fs.chmod(blocked, 0o000);
    try {
      const scan = await walk(root, { include: (entry) => entry.kind === "file" });

      expect(scan.entries.map((entry) => entry.relativePath)).toContain(
        path.join("readable", "ok.txt"),
      );
      expect(scan.entries.map((entry) => entry.relativePath)).not.toContain(
        path.join("blocked", "hidden.txt"),
      );
      expect(scan.failedDirs.map((failure) => failure.relativePath)).toEqual(["blocked"]);
      expect(scan.failedDirs[0]).toMatchObject({ path: blocked, depth: 1 });
      expect((scan.failedDirs[0]?.error as NodeJS.ErrnoException).code).toBe("EACCES");
    } finally {
      await fs.chmod(blocked, 0o755);
    }
  });

  for (const { title, relativePath, depth } of [
    { title: "reports an unreadable walk root in failedDirs with an empty listing", relativePath: "", depth: 0 },
    { title: "reports nested failed directory depth relative to the walk root", relativePath: path.join("parent", "blocked"), depth: 2 },
  ] as const) {
    itPosix(title, async () => {
      const scanRoot = depth === 0 ? path.join(root, "scan") : root;
      const blocked = path.join(scanRoot, relativePath);
      await fs.mkdir(blocked, { recursive: true });
      await fs.writeFile(path.join(blocked, "hidden.txt"), "secret");
      await fs.chmod(blocked, 0o000);
      try {
        const scan = await walkDirectory(scanRoot);
        if (depth === 0) expect(scan.entries).toEqual([]);
        expect(scan.failedDirs.map(failure => failure.relativePath)).toEqual([relativePath]);
        expect(scan.failedDirs[0]).toMatchObject({ path: blocked, depth });
        expect((scan.failedDirs[0]?.error as NodeJS.ErrnoException).code).toBe("EACCES");
      } finally {
        await fs.chmod(blocked, 0o755);
      }
    });
  }
});

describe("private file store mode", () => {
  it("writes JSON under the store root", async () => {
    const store = fileStore({ rootDir: root, private: true });
    await store.writeJson("nested/state.json", { ok: true }, { trailingNewline: true });
    expect(await fs.readFile(path.join(root, "nested", "state.json"), "utf8")).toBe(
      '{\n  "ok": true\n}\n',
    );
    await expect(store.readJson("nested/state.json")).resolves.toEqual({ ok: true });
  });

  it("rejects paths outside the store root", async () => {
    const store = fileStore({ rootDir: root, private: true });
    await expect(store.writeText("../escape.txt", "nope")).rejects.toThrow(/relative path/);
    await expect(store.readTextIfExists("../escape.txt")).rejects.toMatchObject({ code: "invalid-path" });
  });

  it("supports sync JSON writes", async () => {
    const filePath = fileStoreSync({ rootDir: root, private: true }).writeJson("sync.json", {
      ok: true,
    });
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ ok: true });
  });

  it("has explicit lenient read helpers", async () => {
    const store = fileStore({ rootDir: root, private: true });
    await store.writeText("state.txt", "hello");
    await store.writeJson("state.json", { ok: true });

    await expect(store.readTextIfExists("state.txt")).resolves.toBe("hello");
    await expect(store.readJsonIfExists("state.json")).resolves.toEqual({ ok: true });
    await expect(store.readTextIfExists("missing.txt")).resolves.toBeNull();
    await expect(store.readJsonIfExists("missing.json")).resolves.toBeNull();
  });
});

describe("file locks", () => {
  it("supports await using cleanup", async () => {
    const targetPath = path.join(root, "locked.txt");
    let lockPath = "";

    {
      await using lock = await acquireFileLock(targetPath, {
        managerKey: `test-${Date.now()}-${Math.random()}`,
        staleMs: 60_000,
        payload: () => ({ owner: "test" }),
      });
      lockPath = lock.lockPath;
      await expect(fs.stat(lockPath)).resolves.toMatchObject({});
    }

    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("supports manager lifecycle and top-level withFileLock", async () => {
    const targetPath = path.join(root, "managed-lock.txt");
    const manager = createFileLockManager(`manager-${Date.now()}-${Math.random()}`);

    const lock = await manager.acquire(targetPath, {
      staleMs: 60_000,
      metadata: { suite: "new-primitives" },
      payload: () => ({ owner: "manager" }),
    });
    const queued = manager.acquire(targetPath, {
      staleMs: 60_000,
      timeoutMs: 1_000,
      retry: { minTimeout: 1, maxTimeout: 2 },
      payload: () => ({ owner: "manager" }),
    });
    expect(manager.heldEntries()).toHaveLength(1);
    expect(manager.heldEntries()[0]?.metadata).toEqual({ suite: "new-primitives" });
    await lock.release();
    const queuedLock = await queued;
    await queuedLock.release();
    expect(manager.heldEntries()).toEqual([]);

    await expect(
      manager.withLock(
        targetPath,
        { staleMs: 60_000, payload: () => ({ owner: "manager" }) },
        async () => "ok",
      ),
    ).resolves.toBe("ok");

    await expect(
      withFileLock(
        path.join(root, "top-level-lock.txt"),
        { staleMs: 60_000, payload: () => ({ owner: "top-level" }) },
        async () => "locked",
      ),
    ).resolves.toBe("locked");
    manager.reset();
    await manager.drain();
  });
});

describe("regular file append", () => {
  it.each([
    ["async", appendRegularFile],
    ["sync", appendRegularFileSync],
  ] as const)("appends with restrictive permissions and honors max bytes (%s)", async (_kind, append) => {
    const filePath = path.join(root, "events.jsonl");
    await append({ filePath, content: "12345\n", maxFileBytes: 6 });
    await append({ filePath, content: "after\n", maxFileBytes: 6 });

    expect(await fs.readFile(filePath, "utf8")).toBe("12345\n");
    if (process.platform !== "win32") {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    }
  });

  itPosix("rejects symlink parents", async () => {
    const targetDir = path.join(root, "target");
    const linkDir = path.join(root, "link");
    await fs.mkdir(targetDir);
    await fs.symlink(targetDir, linkDir);

    await expect(
      appendRegularFile({
        filePath: path.join(linkDir, "events.jsonl"),
        content: "line\n",
        rejectSymlinkParents: true,
      }),
    ).rejects.toThrow(/symlinked directory/);
    await expect(fs.stat(path.join(targetDir, "events.jsonl"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each([
    ["async", readRegularFile],
    ["sync", readRegularFileSync],
  ] as const)("pins regular file reads against symlink swaps (%s)", async (kind, read) => {
    const filePath = path.join(root, "read-target.txt");
    const secretPath = path.join(root, "read-secret.txt");
    await fs.writeFile(filePath, "safe", "utf8");
    await fs.writeFile(secretPath, "secret", "utf8");

    const originalLstat = syncFs.lstatSync.bind(syncFs);
    let swapped = false;
    using lstatSpy = vi.spyOn(syncFs, "lstatSync").mockImplementation((...args) => {
      const stat = originalLstat(...args);
      if (!swapped && args[0] === filePath) {
        swapped = true;
        syncFs.rmSync(filePath, { force: true });
        syncFs.symlinkSync(secretPath, filePath);
      }
      return stat;
    });

    if (kind === "sync") expect(() => read({ filePath })).toThrow();
    else await expect(read({ filePath })).rejects.toThrow();
    await expect(fs.readFile(secretPath, "utf8")).resolves.toBe("secret");
  });
});

describe("atomic file replacement", () => {
  it("retries transient rename failures and preserves destination spelling", async () => {
    const filePath = path.join(root, "state.json");
    using rename = vi.spyOn(fs, "rename")
      .mockRejectedValueOnce(errno("EBUSY", "busy"))
      .mockRejectedValueOnce(errno("EBUSY", "busy"));
    await replaceFileAtomic({ filePath, content: "ok", renameMaxRetries: 2, renameRetryBaseDelayMs: 0 });
    expect(rename.mock.calls.map(([, dest]) => String(dest))).toEqual([filePath, filePath, filePath]);
    expect(await fs.readFile(filePath, "utf8")).toBe("ok");
  });

  it("can fall back to copy/unlink for permission-style rename failures", async () => {
    const filePath = path.join(root, "windows.json");
    using rename = vi.spyOn(fs, "rename").mockRejectedValue(errno("EPERM", "permission"));
    await replaceFileAtomic({ filePath, content: "copied", copyFallbackOnPermissionError: true });
    expect(await fs.readFile(filePath, "utf8")).toBe("copied");
  });

  for (const { title, sync, name, tempPrefix } of [
    { title: "cleans the temp file after failed replacement", sync: false, name: "fail.json", tempPrefix: ".cron-store" },
    { title: "cleans the sync temp file after failed replacement", sync: true, name: "sync-fail.json", tempPrefix: ".sync-store" },
  ] as const) {
    it(title, async () => {
      const options = { filePath: path.join(root, name), content: "nope", tempPrefix };
      const denied = errno("EACCES", "denied");
      if (sync) {
        using rename = vi.spyOn(syncFs, "renameSync").mockImplementation(() => { throw denied; });
        expect(() => replaceFileAtomicSync(options)).toThrow();
      } else {
        using rename = vi.spyOn(fs, "rename").mockRejectedValue(denied);
        await expect(replaceFileAtomic(options)).rejects.toMatchObject({ code: "EACCES" });
      }
      expect((await fs.readdir(root)).filter(entry => entry.startsWith(tempPrefix))).toEqual([]);
    });
  }

  itPosix("applies requested directory and file modes", async () => {
    const filePath = path.join(root, "nested", "mode.txt");
    await replaceFileAtomic({
      filePath,
      content: "mode",
      dirMode: 0o755,
      mode: 0o644,
    });

    expect((await fs.stat(path.dirname(filePath))).mode & 0o777).toBe(0o755);
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o644);
  });

  it("supports sync replacement", async () => {
    const filePath = path.join(root, "sync", "state.txt");
    replaceFileAtomicSync({
      filePath,
      content: "sync",
      dirMode: 0o755,
      mode: 0o644,
      tempPrefix: ".sync-replace",
    });

    expect(await fs.readFile(filePath, "utf8")).toBe("sync");
    if (process.platform !== "win32") {
      expect((await fs.stat(path.dirname(filePath))).mode & 0o777).toBe(0o755);
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o644);
    }
  });

  it("preserves an existing destination mode when requested", async () => {
    const filePath = path.join(root, "preserve-mode.txt");
    await fs.writeFile(filePath, "old", { mode: 0o640 });
    await fs.chmod(filePath, 0o640);

    await replaceFileAtomic({
      filePath,
      content: "new",
      preserveExistingMode: true,
    });

    expect(await fs.readFile(filePath, "utf8")).toBe("new");
    if (process.platform !== "win32") {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o640);
    }
  });

  for (const { title, name, content, flag } of [
    { title: "syncs the temp file before rename when requested", name: "sync-temp.txt", content: "durable", flag: "syncTempFile" },
    { title: "syncs the parent directory when requested", name: "parent-sync.txt", content: "durable-parent", flag: "syncParentDir" },
  ] as const) {
    it(title, async () => {
      const filePath = path.join(root, name);
      const sync = vi.fn(async () => {});
      const open = vi.fn(async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args);
        handle.sync = sync;
        return handle;
      });
      await replaceFileAtomic({ filePath, content, [flag]: true, fileSystem: { promises: { ...fs, open } } });
      if (flag === "syncParentDir") {
        expect(open.mock.calls.at(-1)?.[0]).toBe(root);
      } else {
        expect(sync).toHaveBeenCalledOnce();
        expect(await fs.readFile(filePath, "utf8")).toBe(content);
      }
    });
  }

  it("can use injected async filesystem operations", async () => {
    const filePath = path.join(root, "injected.txt");
    const rename = vi.fn(fs.rename);
    await replaceFileAtomic({ filePath, content: "injected", fileSystem: { promises: { ...fs, rename } } });
    expect(rename.mock.calls.map(([, dest]) => dest)).toEqual([filePath]);
    expect(await fs.readFile(filePath, "utf8")).toBe("injected");
  });
});

describe("sibling temp files", () => {
  it("writes through a sibling temp file and cleans failures", async () => {
    const finalPath = path.join(root, "download.bin");
    const writtenTempPaths: string[] = [];
    const result = await writeSiblingTempFile({
      dir: root,
      mode: 0o644,
      writeTemp: async (tempPath) => {
        writtenTempPaths.push(tempPath);
        await fs.writeFile(tempPath, "streamed");
        return { name: "download.bin" };
      },
      resolveFinalPath: (value) => path.join(root, value.name),
    });

    expect(result.filePath).toBe(finalPath);
    expect(await fs.readFile(finalPath, "utf8")).toBe("streamed");
    await expect(fs.access(writtenTempPaths[0])).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects final paths outside the temp directory", async () => {
    await expect(
      writeSiblingTempFile({
        dir: root,
        writeTemp: async (tempPath) => {
          await fs.writeFile(tempPath, "escape");
          return "escape";
        },
        resolveFinalPath: () => path.join(path.dirname(root), "escape.txt"),
      }),
    ).rejects.toThrow(/sibling temp directory/);
    expect(await fs.readdir(root)).toEqual([]);
  });
});

describe("path scope directory creation", () => {
  it("creates directories inside the root", async () => {
    const result = await pathScope(root, { label: "test root" }).ensureDir("a/b", { mode: 0o700 });
    expect(result).toEqual({ ok: true, path: path.join(root, "a", "b") });
    await expect(fs.stat(path.join(root, "a", "b"))).resolves.toMatchObject({});
  });

  it("rejects escapes", async () => {
    const result = await pathScope(root, { label: "test root" }).ensureDir("../out");
    expect(result.ok).toBe(false);
  });
});

describe("symlink parent guards", () => {
  it.each([
    ["async", assertNoSymlinkParents],
    ["sync", assertNoSymlinkParentsSync],
  ] as const)("rejects symlink path components (%s)", async (kind, assertParents) => {
    const real = path.join(root, "real");
    const link = path.join(root, "link");
    await fs.mkdir(real);
    await fs.symlink(real, link);
    const options = { rootDir: root, targetPath: path.join(link, "file.txt"), requireDirectories: true };
    if (kind === "sync") expect(() => assertParents(options)).toThrow(/symlinked/);
    else await expect(assertParents(options)).rejects.toThrow(/symlinked/);
  });
});
