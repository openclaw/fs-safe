import fsSync from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertMutationNotDenied } from "../src/deny-mutations.js";
import { assertFileLockSyncRootMutationAllowed } from "../src/file-lock-sync-root.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { captureSubtreeDenial, root } from "../src/root.js";
import { allowWindowsFilesystemStalls, useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
allowWindowsFilesystemStalls();
beforeEach(() => configureFsSafeNative({ mode: "off" }));
afterEach(() => { vi.restoreAllMocks(); __resetFsSafeNativeConfigForTest(); });

describe.runIf(process.platform === "win32")("Windows fallback denial ownership", () => {
  for (const policyKind of ["legacy", "anchored"] as const) {
    it.each([false, true])(`retains ${policyKind} denial after exclusive creation moves (replacement=%s)`, async replace => {
      const directory = await tempRoot("fs-safe-exclusive-denial-");
      const value = path.join(directory, "value");
      const privateDirectory = path.join(directory, "private");
      const movedValue = path.join(privateDirectory, "value");
      await fs.mkdir(privateDirectory);
      const safe = await root(directory);
      const denyMutations = policyKind === "anchored"
        ? { anchoredSubtrees: [captureSubtreeDenial(safe, ["private"])] }
        : { prefixes: [privateDirectory] };
      const open = fs.open.bind(fs);
      let opened: FileHandle | undefined;
      let moved = false;
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (path.resolve(String(args[0])) === value) opened = handle;
        return handle;
      });
      let failure: unknown;
      try {
        try {
          await safe.write("value", "forbidden payload", {
            overwrite: false, mkdir: false, durable: false, denyMutations,
            assertBeforeMutation() {
              if (moved || !opened) return;
              const stat = fsSync.lstatSync(value);
              if (!stat.isFile() || stat.size !== 0) throw new Error("fixture expected an empty created file");
              fsSync.renameSync(value, movedValue);
              moved = true;
              if (replace) fsSync.writeFileSync(value, "replacement bytes");
            },
          });
        } catch (error) { failure = error; }
        expect(moved).toBe(true);
        expect(opened).toBeDefined();
        await expect(opened!.stat()).rejects.toMatchObject({ code: "EBADF" });
        expect(await fs.readFile(movedValue, "utf8")).toBe("");
        expect(failure).toMatchObject({ code: "path-mismatch" });
        if (replace) expect(await fs.readFile(value, "utf8")).toBe("replacement bytes");
        else await expect(fs.lstat(value)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await opened?.close().catch(() => undefined);
      }
    });
  }

  async function shortNameFixture() {
    const directory = await tempRoot("fs-safe-short-prefix-");
    const long = path.join(directory, "Runtime Long Directory Name");
    await fs.mkdir(long);
    const value = path.join(long, "value");
    await fs.writeFile(value, "protected bytes");
    if (/[\"%&|<>^\r\n]/.test(long)) throw new Error("unsafe command pathname for read-only short-name probe");
    const short = execFileSync("cmd.exe", ["/d", "/v:off", "/c", `for %I in ("${long}") do @echo %~sI`], {
      encoding: "utf8", windowsVerbatimArguments: true, timeout: 5000, maxBuffer: 16 * 1024,
    }).trim();
    expect(path.isAbsolute(short)).toBe(true);
    const first = await fs.stat(long, { bigint: true });
    const second = await fs.stat(short, { bigint: true });
    expect([second.dev, second.ino]).toEqual([first.dev, first.ino]);
    expect(await fs.readFile(path.join(short, "value"), "utf8")).toBe("protected bytes");
    const shortNameCreated = path.basename(short).toLowerCase() !== path.basename(long).toLowerCase();
    const safe = await root(directory);
    const policy = { anchoredSubtrees: [captureSubtreeDenial(safe, [path.basename(short)])] };
    return { directory, long, short, value, safe, policy, shortNameCreated };
  }

  for (const consumer of ["Root.remove", "shared policy", "sync lock policy"] as const) {
    it(`protects a long-name target through an actual short-name prefix in ${consumer}`, async context => {
      const { directory, value, safe, policy, shortNameCreated } = await shortNameFixture();
      if (!shortNameCreated) context.skip("test volume did not create a short name for the long directory");
      let failure: unknown;
      try {
        if (consumer === "Root.remove") await safe.remove(path.relative(directory, value), { denyMutations: policy });
        else if (consumer === "shared policy") assertMutationNotDenied(value, policy);
        else assertFileLockSyncRootMutationAllowed(value, policy);
      } catch (error) { failure = error; }
      expect(await fs.readFile(value, "utf8")).toBe("protected bytes");
      expect(failure).toMatchObject({ code: "denied-path" });
    });
  }

  it("keeps Unicode, literal-tilde and unrelated siblings writable beside an 8.3 denial", async context => {
    const { directory, value, safe, policy, shortNameCreated } = await shortNameFixture();
    if (!shortNameCreated) context.skip("test volume did not create a short name for the long directory");
    for (const name of ["caf\u00e9", "ordinary~control", "unrelated"]) {
      await safe.create(name, "ordinary bytes", { denyMutations: policy, durable: false });
      expect(await fs.readFile(path.join(directory, name), "utf8")).toBe("ordinary bytes");
    }
    expect(await fs.readFile(value, "utf8")).toBe("protected bytes");
  });

  it("protects missing normalized descendants beneath a real short-name parent", async context => {
    const { directory, long, short, safe, shortNameCreated } = await shortNameFixture();
    if (!shortNameCreated) context.skip("test volume did not create a short name for the long directory");
    const policy = { anchoredSubtrees: [captureSubtreeDenial(safe, [
      `${path.basename(short)}/caf\u00e9/private`,
    ])] };
    expect(() => assertMutationNotDenied(path.join(long, "cafe\u0301/private/value"), policy))
      .toThrow(expect.objectContaining({ code: "denied-path" }));
    expect(await fs.readdir(long)).toEqual(["value"]);
    expect(await fs.readdir(directory)).toContain(path.basename(long));
  });

  it("does not inspect a blocked suffix beneath a proven-distinct first component", async context => {
    const { directory, long, short, safe, shortNameCreated } = await shortNameFixture();
    if (!shortNameCreated) context.skip("test volume did not create a short name for the long directory");
    const ordinary = path.join(directory, "ordinary");
    await fs.mkdir(ordinary);
    const target = path.join(ordinary, "value");
    await fs.writeFile(target, "ordinary bytes");
    const first = await fs.stat(long, { bigint: true });
    const second = await fs.stat(ordinary, { bigint: true });
    expect(second.ino).not.toBe(first.ino);
    const policy = { anchoredSubtrees: [captureSubtreeDenial(safe, [
      `${path.basename(short)}/blocked/deeper`,
    ])] };
    const lstat = fsSync.lstatSync.bind(fsSync);
    const blockedPrefixes = [
      path.join(long, "blocked"),
      path.join(short, "blocked"),
      path.join(directory, path.basename(short), "blocked"),
      path.join(await fs.realpath(directory), path.basename(short), "blocked"),
    ];
    let blockedReads = 0;
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const observed = String(args[0]);
      if (blockedPrefixes.some(prefix => observed.startsWith(prefix))) {
        blockedReads++;
        throw Object.assign(new Error("protected suffix is unreadable"), { code: "EACCES" });
      }
      return lstat(...args);
    });
    expect(() => assertMutationNotDenied(target, policy)).not.toThrow();
    expect(() => assertFileLockSyncRootMutationAllowed(target, policy)).not.toThrow();
    expect(blockedReads).toBe(0);
    expect(await fs.readFile(target, "utf8")).toBe("ordinary bytes");
  });
});
