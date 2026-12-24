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
  await expect(scoped.mkdir("target", { accessFrom: { path: ".", exclusiveAccess: true, nfs: { mountId: "wrong", authoritativeAccess: true } } })).rejects.toMatchObject(error);
  await expect(scoped.move("source", "target", { resumeNfs: { mountId: "wrong", exclusiveAccess: true, source: identity } })).rejects.toMatchObject(error);
  expect(await fs.readdir(directory)).toEqual(["source"]);
});

describe.runIf(process.platform === "linux" && Boolean(nfsRoot))("confirmed NFS migration", () => {
  it("preserves directory access and safely resumes the exact file move", async () => {
    const directory = await fs.mkdtemp(path.join(nfsRoot!, "fs-safe-nfs-"));
    temporary.tempDirs.push(directory);
    const scoped = await root(directory);
    await using opened = await fs.open(directory);
    const mountId = getNfsMountIdentity(opened.fd);
    expect(typeof mountId).toBe("string");
    const accessFrom = { path: "source", exclusiveAccess: true as const, nfs: { mountId: mountId!, authoritativeAccess: true as const } };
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
  });
});
