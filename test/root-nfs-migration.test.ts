import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getNfsMountIdentity } from "../src/advanced.js";
import { root } from "../src/root.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const temporary = useRealTempDirs();
const nfsRoot = process.env.FS_SAFE_NFS_MIGRATION_ROOT;

it("requires a verified NFS mount for access and resumable moves", async () => {
  const directory = await temporary.tempRoot("fs-safe-nfs-local-");
  const scoped = await root(directory);
  await fs.writeFile(path.join(directory, "source"), "kept");
  const identity = await fs.stat(path.join(directory, "source"), { bigint: true });
  const error = { code: expect.stringMatching(/^(?:helper-unavailable|permission-unverified)$/u) };
  await expect(Reflect.apply(scoped.mkdir, scoped, ["target", { accessFrom: { path: ".", exclusiveAccess: true,
    nfs: { mountId: "wrong", authoritativeAccess: true } } }])).rejects.toThrow(/ownerOnlyCreation/u);
  await expect(scoped.mkdir("target", { accessFrom: { path: ".", exclusiveAccess: true, nfs: { mountId: "wrong", authoritativeAccess: true, ownerOnlyCreation: true } } })).rejects.toMatchObject(error);
  await expect(scoped.move("source", "target", { resumeNfs: { mountId: "wrong", exclusiveAccess: true, source: identity } })).rejects.toMatchObject(error);
  expect(await fs.readdir(directory)).toEqual(["source"]);
});

describe.runIf(process.platform === "linux" && Boolean(nfsRoot))("confirmed NFS migration", () => {
  it("rejects a different destination mount before creating its missing parent chain", async () => {
    const source = await fs.mkdtemp(path.join(nfsRoot!, "fs-safe-nfs-source-"));
    temporary.tempDirs.push(source);
    const local = await temporary.tempRoot("fs-safe-nfs-local-parent-");
    let common = source;
    while (!local.startsWith(`${common}${path.sep}`) && common !== path.parse(common).root) common = path.dirname(common);
    const scoped = await root(common);
    await using opened = await fs.open(source);
    const mountId = getNfsMountIdentity(opened.fd)!;
    await expect(scoped.mkdir(path.relative(common, path.join(local, "missing", "child", "target")), {
      accessFrom: { path: path.relative(common, source), exclusiveAccess: true, nfs: { mountId, authoritativeAccess: true, ownerOnlyCreation: true } },
    })).rejects.toMatchObject({ code: "permission-unverified" });
    expect(await fs.readdir(local)).toEqual([]);
  });

  it("preserves directory access and safely resumes the exact file move", async () => {
    const directory = await fs.mkdtemp(path.join(nfsRoot!, "fs-safe-nfs-"));
    temporary.tempDirs.push(directory);
    const scoped = await root(directory);
    await using opened = await fs.open(directory);
    const mountId = getNfsMountIdentity(opened.fd);
    expect(typeof mountId).toBe("string");
    const accessFrom = { path: "source", exclusiveAccess: true as const, nfs: { mountId: mountId!, authoritativeAccess: true as const, ownerOnlyCreation: true as const } };
    const from = path.join(directory, "source");
    const to = path.join(directory, "target");
    await fs.mkdir(from);
    await fs.chmod(from, 0o2770);
    await expect(scoped.mkdir("target", { accessFrom: { path: "source", exclusiveAccess: true } })).rejects.toMatchObject({ code: "helper-unavailable" });
    await scoped.mkdir("target", { accessFrom });
    await scoped.mkdir("target", { accessFrom });
    expect((await fs.stat(to)).mode & 0o7777).toBe(0o2770);
    await fs.writeFile(path.join(from, "file"), "kept");
    const source = await fs.stat(path.join(from, "file"), { bigint: true });
    const options = { resumeNfs: { mountId: mountId!, source, exclusiveAccess: true as const } };
    await fs.writeFile(path.join(to, "file"), "collision");
    await expect(scoped.move("source/file", "target/file", options)).rejects.toMatchObject({ code: "already-exists" });
    await expect(scoped.move("source/file", "target/file", { resumeNfs: { ...options.resumeNfs, source: { dev: source.dev, ino: source.ino + 1n } } })).rejects.toMatchObject({ code: "path-mismatch" });
    expect(await fs.readFile(path.join(to, "file"), "utf8")).toBe("collision");
    await fs.unlink(path.join(to, "file"));
    await fs.link(path.join(from, "file"), path.join(to, "file"));
    await scoped.move("source/file", "target/file", options);
    await scoped.move("source/file", "target/file", options);
    expect(await fs.stat(path.join(to, "file"), { bigint: true })).toMatchObject({ dev: source.dev, ino: source.ino, nlink: 1n });
    expect(await fs.readFile(path.join(to, "file"), "utf8")).toBe("kept");
    await expect(fs.lstat(path.join(from, "file"))).rejects.toMatchObject({ code: "ENOENT" });
    await fs.rename(path.join(to, "file"), path.join(to, "saved"));
    await fs.writeFile(path.join(to, "file"), "foreign");
    const failure = await scoped.move("source/file", "target/file", options).catch(error => error);
    expect(failure).toMatchObject({ code: "path-mismatch" });
    expect(failure.details).toBeUndefined();
    expect(await fs.readFile(path.join(to, "file"), "utf8")).toBe("foreign");
    expect(await fs.readFile(path.join(to, "saved"), "utf8")).toBe("kept");
  });
});

const maskedRoot = process.env.FS_SAFE_NFS_MASKED_ROOT;

it.runIf(process.platform === "linux" && Boolean(maskedRoot))("restores an unused POSIX ACL mask only on a confirmed NFSv4 POSIX server", async () => {
  const directory = maskedRoot!;
  const scoped = await root(directory);
  await using opened = await fs.open(directory);
  const mountId = getNfsMountIdentity(opened.fd)!;
  const nfs = { mountId, authoritativeAccess: true as const, ownerOnlyCreation: true as const };
  const accessFrom = { path: "source", exclusiveAccess: true as const, nfs };
  await expect(scoped.mkdir("target", { accessFrom })).rejects.toMatchObject({ code: "permission-unverified" });
  await expect(fs.lstat(path.join(directory, "target"))).rejects.toMatchObject({ code: "ENOENT" });
  const confirmed = { ...accessFrom, nfs: { ...nfs, posixAclMode: true as const } };
  await scoped.mkdir("target", { accessFrom: confirmed });
  await scoped.mkdir("target", { accessFrom: confirmed });
  expect((await fs.stat(path.join(directory, "target"))).mode & 0o7777).toBe(0o770);
});

const casefoldRoot = process.env.FS_SAFE_NFS_CASEFOLD_ROOT;

it.runIf(process.platform === "linux" && Boolean(casefoldRoot))("refuses two names for one NFS directory entry before unlinking", async () => {
  const directory = await fs.mkdtemp(path.join(casefoldRoot!, "fs-safe-nfs-alias-"));
  temporary.tempDirs.push(directory);
  const scoped = await root(directory);
  await using opened = await fs.open(directory);
  const mountId = getNfsMountIdentity(opened.fd)!;
  const source = path.join(directory, "source");
  const unrelated = path.join(directory, "unrelated");
  await fs.writeFile(source, "kept");
  await fs.link(source, unrelated);
  const identity = await fs.stat(source, { bigint: true });
  expect(await fs.stat(path.join(directory, "SOURCE"), { bigint: true })).toMatchObject({ ino: identity.ino, nlink: 2n });
  await expect(scoped.move("source", "SOURCE", { resumeNfs: { mountId, exclusiveAccess: true, source: identity } })).rejects.toMatchObject({ code: "path-mismatch" });
  expect(await fs.readdir(directory)).toEqual(expect.arrayContaining(["source", "unrelated"]));
  expect(await fs.stat(source, { bigint: true })).toMatchObject({ ino: identity.ino, nlink: 2n });
  expect(await fs.readFile(unrelated, "utf8")).toBe("kept");
});
