import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getNativeBinding } from "../src/native.js";
import { root } from "../src/root.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const temporary = useRealTempDirs();
const observed = (path: string) => ({ path, exclusiveAccess: true as const, ownership: "caller-observed" as const });
const binding = getNativeBinding();
const available = typeof binding?.preserveObservedDirectoryAccess === "function";
const darwin = (() => {
  if (process.platform !== "darwin" || !available) return false;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-observed-probe-"));
  let fd: number | undefined;
  try {
    fd = fs.openSync(directory, "r");
    return binding!.preserveObservedDirectoryAccess!(fd, fd, true);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && ["ENOTSUP", "EOPNOTSUPP"].includes(String(error.code))) return false;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmdirSync(directory);
  }
})();
const privilegedProof = process.env.FS_SAFE_DIRECTORY_OBSERVED_PROOF === "1";
if (privilegedProof && (!available || !darwin || process.geteuid?.() === 0)) {
  throw new Error("observed directory proof requires the native helper and a non-root APFS runner");
}

function access(pathname: string) {
  const { uid, gid, mode } = fs.statSync(pathname);
  return { uid, gid, mode: mode & 0o7777 };
}

function storedAccess(pathname: string) {
  const [uid, gid, mode] = execFileSync("sudo", ["-n", "/usr/bin/stat", "-f", "%u:%g:%p", pathname], { encoding: "utf8" }).trim().split(":");
  return { uid: Number(uid), gid: Number(gid), mode: Number.parseInt(mode!, 8) & 0o7777 };
}

it.runIf(available && !darwin)("rejects caller-observed access outside supported APFS", async () => {
  const directory = await temporary.tempRoot("fs-safe-observed-unsupported-");
  const scoped = await root(directory);
  await expect(scoped.mkdir("target", { accessFrom: observed(".") })).rejects.toMatchObject({ code: "helper-unavailable" });
  expect(fs.readdirSync(directory)).toEqual([]);
});

describe.skipIf(!available || !darwin)("caller-observed directory access", () => {
  it("prepares and reuses a matching directory without changing the source", async () => {
    const directory = await temporary.tempRoot("fs-safe-observed-access-");
    const source = path.join(directory, "source");
    const target = path.join(directory, "target");
    fs.mkdirSync(source);
    fs.chmodSync(source, 0o2770);
    fs.writeFileSync(path.join(source, "original"), "kept");
    const before = access(source);
    const scoped = await root(directory);
    await scoped.mkdir("target", { accessFrom: observed("source") });
    expect(access(target)).toEqual(before);
    fs.writeFileSync(path.join(target, "sentinel"), "kept");
    await scoped.mkdir("target", { accessFrom: observed("source") });
    expect(access(source)).toEqual(before);
    expect(fs.readFileSync(path.join(source, "original"), "utf8")).toBe("kept");
    expect(fs.readFileSync(path.join(target, "sentinel"), "utf8")).toBe("kept");
  });

  it.each([0o707, 0o470])("rejects non-monotonic permissions %o", async mode => {
    const directory = await temporary.tempRoot("fs-safe-observed-mode-");
    const source = path.join(directory, "source");
    fs.mkdirSync(source);
    fs.chmodSync(source, mode);
    const scoped = await root(directory);
    try {
      await expect(scoped.mkdir("target", { accessFrom: observed("source") })).rejects.toMatchObject({ code: "permission-unverified" });
      expect(access(source).mode).toBe(mode);
      expect(fs.readdirSync(directory)).toEqual(["source"]);
    } finally {
      fs.chmodSync(source, 0o700);
    }
  });

  it("rejects an extended ACL without changing it", async () => {
    const directory = await temporary.tempRoot("fs-safe-observed-acl-");
    const source = path.join(directory, "source");
    fs.mkdirSync(source);
    execFileSync("chmod", ["+a", "everyone allow read", source]);
    const before = execFileSync("ls", ["-lde", source], { encoding: "utf8" });
    const scoped = await root(directory);
    await expect(scoped.mkdir("target", { accessFrom: observed("source") })).rejects.toMatchObject({ code: "helper-unavailable" });
    expect(execFileSync("ls", ["-lde", source], { encoding: "utf8" })).toBe(before);
    expect(fs.readdirSync(directory)).toEqual(["source"]);
  });

  it.runIf(privilegedProof).each(["owner", "group", "both"] as const)("normalizes a matching destination's stored unknown %s", async kind => {
    const directory = await temporary.tempRoot("fs-safe-observed-unknown-");
    const source = path.join(directory, "source");
    const target = path.join(directory, "target");
    const actual = {
      uid: kind === "group" ? process.geteuid!() : 99,
      gid: kind === "owner" ? process.getegid!() : 99,
      mode: 0o2770,
    };
    for (const pathname of [source, target]) {
      fs.mkdirSync(pathname);
      execFileSync("sudo", ["-n", "chown", `${actual.uid}:${actual.gid}`, pathname]);
      execFileSync("sudo", ["-n", "chmod", "2770", pathname]);
      expect(storedAccess(pathname)).toEqual(actual);
    }
    fs.writeFileSync(path.join(target, "sentinel"), "kept");
    const expected = { uid: process.geteuid!(), gid: process.getegid!(), mode: 0o2770 };
    expect(access(source)).toEqual(expected);
    const scoped = await root(directory);
    await expect(scoped.mkdir("strict", { accessFrom: { path: "source", exclusiveAccess: true } })).rejects.toMatchObject({ code: "helper-unavailable" });
    await scoped.mkdir("source", { accessFrom: observed("source") });
    expect(storedAccess(source)).toEqual(actual);
    await scoped.mkdir("target", { accessFrom: observed("source") });
    expect(storedAccess(target)).toEqual(expected);
    await scoped.mkdir("created", { accessFrom: observed("source") });
    expect(storedAccess(path.join(directory, "created"))).toEqual(expected);
    expect(storedAccess(source)).toEqual(actual);
    expect(fs.readFileSync(path.join(target, "sentinel"), "utf8")).toBe("kept");
  });

  it.runIf(privilegedProof)("leaves a mismatched ambiguous destination untouched", async () => {
    const directory = await temporary.tempRoot("fs-safe-observed-mismatch-");
    const source = path.join(directory, "source");
    const target = path.join(directory, "target");
    fs.mkdirSync(source, { mode: 0o700 });
    fs.mkdirSync(target, { mode: 0o755 });
    fs.chmodSync(target, 0o755);
    execFileSync("sudo", ["-n", "chown", "99:99", target]);
    const before = storedAccess(target);
    const scoped = await root(directory);
    await expect(scoped.mkdir("target", { accessFrom: observed("source") })).rejects.toMatchObject({ code: "permission-unverified" });
    expect(storedAccess(target)).toEqual(before);
  });

  it.runIf(privilegedProof)("keeps foreign-group setgid normalization complete or unchanged", async () => {
    const directory = await temporary.tempRoot("fs-safe-observed-foreign-group-");
    const source = path.join(directory, "source");
    const target = path.join(directory, "target");
    const gid = [12345, 23456, 34567].find(candidate =>
      execFileSync("/usr/bin/dsmemberutil", ["checkmembership", "-u", String(process.geteuid!()), "-g", String(candidate)], { encoding: "utf8" }).trim() === "user is not a member of the group")!;
    expect(gid).toBeDefined();
    for (const pathname of [source, target]) {
      fs.mkdirSync(pathname);
      execFileSync("sudo", ["-n", "chown", `99:${gid}`, pathname]);
      execFileSync("sudo", ["-n", "chmod", "2770", pathname]);
    }
    const before = storedAccess(target);
    const scoped = await root(directory);
    await expect(scoped.mkdir("created", { accessFrom: observed("source") })).rejects.toMatchObject({ code: "permission-denied" });
    expect(fs.existsSync(path.join(directory, "created"))).toBe(false);
    const result = await scoped.mkdir("target", { accessFrom: observed("source") }).then(
      () => ({ allowed: true as const }),
      (error: unknown) => ({ allowed: false as const, error }),
    );
    if (result.allowed) {
      expect(storedAccess(target)).toEqual({ ...before, uid: process.geteuid!() });
    } else {
      expect(result.error).toMatchObject({ code: "permission-denied" });
      expect(storedAccess(target)).toEqual(before);
    }
    expect(storedAccess(source)).toEqual(before);
  });
});
