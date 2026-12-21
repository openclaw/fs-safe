import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itPosix, useTempDirs } from "./helpers/vitest.js";
import { realpathSync } from "../src/realpath.js";
import { readSecureFile } from "../src/secure-file.js";

const { tempRoot } = useTempDirs();

async function secretFile() {
  const root = await tempRoot("fs-safe-secure-failure-");
  const filePath = path.join(root, "secret");
  await fs.writeFile(filePath, "secret", { mode: 0o600 });
  return { root, filePath };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("secure file inspection failures", () => {
  it("wraps missing-file inspection with the requested label", async () => {
    const root = await tempRoot("fs-safe-secure-missing-");
    const filePath = path.join(root, "missing");
    await expect(readSecureFile({ filePath, label: "Signing key" })).rejects.toMatchObject({
      code: "not-found",
      message: `Signing key is not readable: ${filePath}`,
    });
  });

  it("preserves non-symlink open failures", async () => {
    const { filePath } = await secretFile();
    const denied = Object.assign(new Error("open denied"), { code: "EACCES" });
    vi.spyOn(fs, "open").mockRejectedValueOnce(denied);
    await expect(readSecureFile({ filePath })).rejects.toBe(denied);
  });

  it.each([
    { allowInsecure: false, failure: undefined, failClose: false },
    { allowInsecure: true, failure: undefined, failClose: false },
    { allowInsecure: false, failure: new Error("descriptor unavailable"), failClose: true },
    { allowInsecure: true, failure: new Error("descriptor unavailable"), failClose: true },
  ])("closes before a permission fd getter's microtask ($allowInsecure, $failClose)", async ({
    allowInsecure, failure, failClose,
  }) => {
    const { root, filePath } = await secretFile();
    const events: string[] = [];
    let inspectPermissions = false;
    const realpath = realpathSync.native;
    vi.spyOn(realpathSync, "native").mockImplementation((...args) => {
      const resolved = realpath(...args);
      if (args[0] === root) inspectPermissions = true;
      return resolved;
    });
    const realOpen = fs.open.bind(fs);
    let opened: fs.FileHandle | undefined;
    let closeReceiver: unknown;
    let close: ReturnType<typeof vi.spyOn> | undefined;
    let read: ReturnType<typeof vi.spyOn> | undefined;
    let readFile: ReturnType<typeof vi.spyOn> | undefined;
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = opened = await realOpen(...args);
      const descriptor = handle.fd;
      Object.defineProperty(handle, "fd", {
        configurable: true,
        get() {
          if (inspectPermissions) {
            events.push("fd");
            queueMicrotask(() => events.push("microtask"));
            throw failure;
          }
          return descriptor;
        },
      });
      const realClose = handle.close;
      close = vi.spyOn(handle, "close").mockImplementation(function (this: fs.FileHandle) {
        closeReceiver = this;
        events.push("close");
        Reflect.deleteProperty(handle, "fd");
        return realClose.call(this).then(() => {
          if (failClose) throw new Error("close failed");
        });
      });
      read = vi.spyOn(handle, "read");
      readFile = vi.spyOn(handle, "readFile");
      return handle;
    });

    await expect(readSecureFile({
      filePath, trust: { trustedDirs: [root] }, permissions: { allowInsecure },
    })).rejects.toBe(failure);
    expect(events).toEqual(["fd", "close", "microtask"]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(closeReceiver).toBe(opened);
    expect(opened?.fd).toBe(-1);
    expect(read).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  itPosix("classifies an ELOOP open race as a symlink refusal", async () => {
    const { filePath } = await secretFile();
    vi.spyOn(fs, "open").mockRejectedValueOnce(Object.assign(new Error("loop"), { code: "ELOOP" }));
    await expect(readSecureFile({ filePath })).rejects.toMatchObject({ code: "symlink" });
  });

  itPosix("refuses a path swapped to a symlink after the handle opens", async () => {
    const { root, filePath } = await secretFile();
    const oldPath = path.join(root, "old");
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      await fs.rename(filePath, oldPath);
      await fs.symlink(oldPath, filePath);
      return handle;
    });
    await expect(readSecureFile({ filePath })).rejects.toMatchObject({ code: "symlink" });
  });

  it("refuses a different file swapped under an opened handle", async () => {
    const { root, filePath } = await secretFile();
    const oldPath = path.join(root, "old");
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      await fs.rename(filePath, oldPath);
      await fs.writeFile(filePath, "replacement", { mode: 0o600 });
      return handle;
    });
    await expect(readSecureFile({ filePath })).rejects.toMatchObject({ code: "path-mismatch" });
  });

  itPosix("fails closed when simulated Windows permission inspection cannot complete", async () => {
    const { filePath } = await secretFile();
    const realLstat = fsSync.lstatSync.bind(fsSync);
    let calls = 0;
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      calls += 1;
      if (calls === 3) throw Object.assign(new Error("permission inspection denied"), { code: "EACCES" });
      return realLstat(...args);
    });
    await expect(
      readSecureFile({ filePath, inject: { platform: "win32" } }),
    ).rejects.toMatchObject({
      code: "permission-unverified",
      category: "operational",
      message: expect.stringContaining("Error: permission inspection denied"),
    });
  });

  it("times out a stalled read and closes its pinned handle", async () => {
    const { filePath } = await secretFile();
    const realOpen = fs.open.bind(fs);
    let close: ReturnType<typeof vi.spyOn>;
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      close = vi.spyOn(handle, "close");
      vi.spyOn(handle, "read").mockImplementation(() => new Promise(() => undefined));
      return handle;
    });
    await expect(
      readSecureFile({ filePath, permissions: { allowInsecure: true }, io: { timeoutMs: 1 } }),
    ).rejects.toMatchObject({ code: "timeout", message: "secure file read timed out after 1ms" });
    expect(close!).toHaveBeenCalledOnce();
  });

  it("rejects a descriptor that does not identify a regular file", async () => {
    const { root, filePath } = await secretFile();
    const directoryStat = await fs.stat(root, { bigint: true });
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      vi.spyOn(fsSync, "fstatSync").mockReturnValueOnce(directoryStat);
      return handle;
    });
    await expect(readSecureFile({ filePath })).rejects.toMatchObject({ code: "not-file" });
  });

  it("rejects a realpath identity that differs from the opened descriptor", async () => {
    const { root, filePath } = await secretFile();
    const otherPath = path.join(root, "other");
    await fs.writeFile(otherPath, "other", { mode: 0o600 });
    const realStat = fsSync.statSync.bind(fsSync);
    const changedIdentity = vi.spyOn(fsSync, "statSync").mockImplementationOnce((...args) => {
      return realStat(otherPath, args[1]);
    });
    await expect(readSecureFile({ filePath })).rejects.toMatchObject({ code: "path-mismatch" });
    expect(changedIdentity).toHaveBeenCalledTimes(1);
  });

  itPosix("rejects a descriptor reported as owned by another uid", () => checkOwner("foreign"));
  itPosix("fails closed before reading when the descriptor owner uid is unavailable", () => checkOwner("missing"));

  async function checkOwner(owner: "foreign" | "missing") {
    const { filePath } = await secretFile();
    const realOpen = fs.open.bind(fs);
    let read: ReturnType<typeof vi.spyOn>;
    let readFile: ReturnType<typeof vi.spyOn>;
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      read = vi.spyOn(handle, "read");
      readFile = vi.spyOn(handle, "readFile");
      const actual = await handle.stat({ bigint: true });
      const uid = owner === "missing" ? undefined : BigInt(process.geteuid?.() ?? actual.uid) + 1n;
      vi.spyOn(fsSync, "fstatSync").mockReturnValueOnce(Object.assign(actual, { uid }));
      return handle;
    });
    const expected = owner === "missing"
      ? { code: "permission-unverified", category: "operational" }
      : { code: "not-owned" };
    await expect(readSecureFile({ filePath })).rejects.toMatchObject(expected);
    expect(read!).not.toHaveBeenCalled();
    expect(readFile!).not.toHaveBeenCalled();
  }

  itPosix("uses the effective uid when the real and effective identities differ", async () => {
    const { filePath } = await secretFile();
    const ownerUid = fsSync.statSync(filePath).uid;
    const getuid = vi.spyOn(process, "getuid").mockReturnValue(ownerUid + 1);
    const geteuid = vi.spyOn(process, "geteuid").mockReturnValue(ownerUid);

    const result = await readSecureFile({ filePath });
    expect(result.buffer.toString()).toBe("secret");
    expect(geteuid).toHaveBeenCalledTimes(1);
    expect(getuid).not.toHaveBeenCalled();
  });

  itPosix("rejects an owner that matches only the real uid", async () => {
    const { filePath } = await secretFile();
    const ownerUid = fsSync.statSync(filePath).uid;
    const getuid = vi.spyOn(process, "getuid").mockReturnValue(ownerUid);
    vi.spyOn(process, "geteuid").mockReturnValue(ownerUid + 1);

    await expect(readSecureFile({ filePath })).rejects.toMatchObject({
      code: "not-owned",
      message: expect.stringContaining(`effective user (uid=${ownerUid + 1})`),
    });
    expect(getuid).not.toHaveBeenCalled();
  });

  itPosix("fails closed when the effective uid is unavailable", async () => {
    const { filePath } = await secretFile();
    const ownerUid = fsSync.statSync(filePath).uid;
    const getuid = vi.spyOn(process, "getuid").mockReturnValue(ownerUid);
    vi.spyOn(process, "geteuid").mockReturnValue(undefined as never);

    await expect(readSecureFile({ filePath })).rejects.toMatchObject({
      code: "permission-unverified",
      category: "operational",
      message: expect.stringContaining("owner identity could not be verified"),
    });
    expect(getuid).not.toHaveBeenCalled();
  });
});
