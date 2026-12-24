import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replaceFileAtomic, replaceFileAtomicSync } from "../src/replace-file.js";
import { writeJson, writeJsonSync } from "../src/json.js";
import { writeSiblingTempFile } from "../src/sibling-temp.js";
import { root } from "../src/root.js";
import { writeSecretFileAtomic, createSecretFileAtomic } from "../src/secret-file.js";
import { fileStoreSync, fileStore } from "../src/store.js";
import { __resetNativeLoaderForTest, __setNativeLoaderForTest, getNativeBinding } from "../src/native.js";
import { __resetFsSafeNativeConfigForTest, configureFsSafeNative } from "../src/native-config.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const binding = process.platform === "darwin" ? getNativeBinding() : undefined;
const atomic = (filePath: string) => ({ filePath, content: "data", syncTempFile: true, syncParentDir: true });
const writes = {
  root: async (dir: string) => (await root(dir)).write("file", "data"),
  rootJson: async (dir: string) => (await root(dir)).writeJson("file", {}),
  json: (dir: string) => writeJson(path.join(dir, "file"), {}),
  jsonSync: (dir: string) => writeJsonSync(path.join(dir, "file"), {}),
  atomic: (dir: string) => replaceFileAtomic(atomic(path.join(dir, "file"))),
  atomicSync: (dir: string) => replaceFileAtomicSync(atomic(path.join(dir, "file"))),
  sibling: (dir: string) => writeSiblingTempFile({
    dir, writeTemp: candidate => fsp.writeFile(candidate, "data"), resolveFinalPath: () => path.join(dir, "file"),
    syncTempFile: true, syncParentDir: true,
  }),
  secret: (rootDir: string) => writeSecretFileAtomic({ rootDir, filePath: path.join(rootDir, "file"), content: "data" }),
  store: (rootDir: string) => fileStore({ rootDir }).writeText("file", "data"),
  storeSync: (rootDir: string) => fileStoreSync({ rootDir }).writeText("file", "data"),
};
afterEach(() => vi.restoreAllMocks());

describe.runIf(process.platform === "darwin")("optional macOS flush sharing", () => {
  afterEach(() => {
    __resetNativeLoaderForTest();
    __resetFsSafeNativeConfigForTest();
  });

  it.each(["jsonSync", "atomic", "atomicSync", "sibling", "storeSync"] as const)(
    "keeps %s portable with an unavailable required addon", async name => {
      const dir = await tempRoot("fs-safe-optional-");
      configureFsSafeNative({ mode: "require" });
      __setNativeLoaderForTest(() => { throw new Error("missing addon"); });
      await writes[name](dir);
      expect(fs.readdirSync(dir)).toEqual(["file"]);
    },
  );

  it("does not probe the addon for file-only sync", async () => {
    const dir = await tempRoot("fs-safe-file-only-");
    const load = vi.fn(() => { throw new Error("unexpected probe"); });
    configureFsSafeNative({ mode: "auto" });
    __setNativeLoaderForTest(load);
    const options = { ...atomic(path.join(dir, "file")), syncParentDir: false };
    await replaceFileAtomic(options);
    replaceFileAtomicSync(options);
    expect(load).not.toHaveBeenCalled();
  });

  it.each([false, true])("honors a beforeRename change to syncParentDir=%s", async enabled => {
    const dir = await tempRoot("fs-safe-late-sync-");
    configureFsSafeNative({ mode: "auto" });
    const flush = vi.fn(() => true);
    __setNativeLoaderForTest(() => ({ closeOwnedFd: fs.closeSync, flushDarwinSync: flush, flushDarwin: async () => flush() }));
    const events: string[] = [];
    const observe = (fd: number) => { events.push(fs.fstatSync(fd).isFile() ? "file" : "parent"); };
    vi.spyOn(fs, "fsyncSync").mockImplementation(observe);
    const open = fsp.open;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "sync").mockImplementation(async () => observe(handle.fd));
      return handle;
    });
    for (const replace of [replaceFileAtomic, replaceFileAtomicSync]) {
      const options = {
        ...atomic(path.join(dir, "file")), syncParentDir: !enabled,
        beforeRename() { events.push("hook"); options.syncParentDir = enabled; },
      };
      await replace(options);
      expect(events.splice(0)).toEqual(enabled ? ["file", "hook", "parent"] : ["file", "hook"]);
      expect(flush).not.toHaveBeenCalled();
    }
  });
});

function intercept(call: (fd: number, full: boolean) => boolean) {
  vi.spyOn(binding!, "flushDarwin").mockImplementation(async (fd, full) => call(fd, full));
  vi.spyOn(binding!, "flushDarwinSync").mockImplementation(call);
}

describe.runIf(binding?.flushDarwin && binding.flushDarwinSync)("macOS durable publication", () => {
  for (const [name, write] of Object.entries(writes)) {
    it.each(["ok", "unsupported", "fallback-error", "stage-error"])(
      name + " handles %s", async outcome => {
        const dir = await tempRoot("fs-safe-publication-");
        const target = path.join(dir, "file");
        const events: string[] = [];
        let stagedFd: number | undefined;
        intercept((fd, full) => {
          const directory = fs.fstatSync(fd).isDirectory();
          expect(fs.existsSync(target)).toBe(full);
          events.push(directory ? "directory" : full ? "fallback" : "stage");
          if (directory) return outcome === "ok";
          stagedFd ??= fd;
          expect(fd).toBe(stagedFd);
          if (outcome === "stage-error" || full && outcome === "fallback-error") {
            throw Object.assign(new Error("flush failure"), { code: "EIO" });
          }
          return true;
        });
        const operation = Promise.resolve().then(() => write(dir));
        if (outcome.endsWith("error")) await expect(operation).rejects.toThrow();
        else await operation;
        expect(events).toEqual(outcome === "stage-error" ? ["stage"] :
          outcome === "ok" ? ["stage", "directory"] : ["stage", "directory", "fallback"]);
        expect(fs.readdirSync(dir)).toEqual(outcome === "stage-error" ? [] : ["file"]);
      },
    );
  }

  it.each(["EPERM", "EIO"])("handles a native parent error after Root publication (%s)", async code => {
    const dir = await tempRoot("fs-safe-parent-");
    const calls: string[] = [];
    intercept((fd, full) => {
      if (fs.fstatSync(fd).isDirectory()) {
        calls.push("parent");
        throw Object.assign(new Error("parent failed"), { code });
      }
      calls.push(full ? "full" : "barrier");
      return true;
    });
    if (code === "EIO") await expect(writes.root(dir)).rejects.toThrow();
    else await writes.root(dir);
    expect(calls).toEqual(code === "EIO" ? ["barrier", "parent"] : ["barrier", "parent", "full"]);
    expect(fs.readFileSync(path.join(dir, "file"), "utf8")).toBe("data");
  });

  it("fully syncs the retained descriptor when the atomic parent cannot open", async () => {
    const dir = await tempRoot("fs-safe-parent-");
    const open = fsp.open;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (args[1] === "r" && args[0] === dir) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return open(...args);
    });
    const calls: number[] = [];
    intercept((fd, full) => {
      expect(fs.fstatSync(fd).isFile()).toBe(true);
      expect(full).toBe(calls.length === 1);
      calls.push(fd);
      return true;
    });
    await writes.json(dir);
    expect(calls).toEqual([expect.any(Number), calls[0]]);
  });

  it("keeps a full stage flush when verification can replace the descriptor", async () => {
    const dir = await tempRoot("fs-safe-replaced-");
    const filePath = path.join(dir, "file");
    const staged: number[] = [];
    const sync = fs.fsyncSync;
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (fs.fstatSync(fd).isFile()) staged.push(fd);
      sync(fd);
    });
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      fs.copyFileSync(from, to);
      fs.unlinkSync(from);
    });
    intercept((_fd, full) => !full);
    replaceFileAtomicSync({ ...atomic(filePath), renameIdentity: "verify-content-with-lock" });
    expect(staged).toHaveLength(1);
    expect(fs.readFileSync(filePath, "utf8")).toBe("data");
  });

  it("keeps strict file and custom adapter syncs full", async () => {
    const rootDir = await tempRoot("fs-safe-publication-");
    const filePath = path.join(rootDir, "file");
    const native = vi.fn(() => true);
    intercept(native);
    const sync = vi.spyOn(fs, "fsync");
    await createSecretFileAtomic({ rootDir, filePath, content: "data", durable: "file" });
    expect(sync).toHaveBeenCalledTimes(2);
    const fsyncSync = vi.fn(fs.fsyncSync);
    replaceFileAtomicSync({ ...atomic(filePath), fileSystem: { ...fs, fsyncSync } });
    expect(fsyncSync).toHaveBeenCalledTimes(2);
    let asyncSyncs = 0;
    await replaceFileAtomic({ ...atomic(filePath), fileSystem: { promises: { ...fsp, async open(...args) {
      const handle = await fsp.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { asyncSyncs++; await sync(); };
      return handle;
    } } } });
    expect(asyncSyncs).toBe(2);
    expect(native).not.toHaveBeenCalled();
  });
});
