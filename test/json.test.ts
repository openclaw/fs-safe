import { getNativeBinding } from "../src/native.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itPosix, useRealTempDirs, useTempDirs } from "./helpers/vitest.js";
import { createAsyncLock } from "../src/async-lock.js";
import { writeTextAtomic } from "../src/atomic.js";
import { FsSafeError } from "../src/errors.js";
import {
  JsonFileReadError,
  readRootJsonObjectSync,
  readRootStructuredFileSync,
  readJson,
  readJsonIfExists,
  readJsonSync,
  tryReadJson,
  writeJson,
  writeJsonSync,
} from "../src/json.js";

import { bindHandle } from "./helpers/file-handle-proxy.js";

const { tempRoot } = useTempDirs();
const { tempRoot: realRoot } = useRealTempDirs();
afterEach(() => vi.restoreAllMocks());

async function countSyncs(write: () => Promise<unknown>) {
  const sync = vi.fn(async () => {});
  const binding = process.platform === "darwin" ? getNativeBinding() : undefined;
  if (binding?.flushDarwin) vi.spyOn(binding, "flushDarwin").mockImplementation(async () => { await sync(); return true; });
  const open = fs.open.bind(fs);
  const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) =>
    bindHandle(await open(...args), { sync }));
  try {
    await write();
    return sync.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

describe("json file helpers", () => {
  it("writes formatted JSON atomically with an optional trailing newline", async () => {
    const root = await tempRoot("fs-safe-json-");
    const filePath = path.join(root, "nested", "state.json");

    await writeJson(filePath, { ok: true }, { mode: 0o600, trailingNewline: true });

    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("{\n  \"ok\": true\n}\n");
    await expect(tryReadJson(filePath)).resolves.toEqual({ ok: true });
    await expect(readJson(filePath)).resolves.toEqual({ ok: true });
  });

  it("uses dirMode and trailingNewline consistently for text writes", async () => {
    const root = await tempRoot("fs-safe-json-");
    const filePath = path.join(root, "nested", "note.txt");

    await writeTextAtomic(filePath, "hello", {
      dirMode: 0o700,
      mode: 0o600,
      trailingNewline: true,
    });

    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("hello\n");
    if (process.platform !== "win32") {
      const dirStat = await fs.stat(path.dirname(filePath));
      const fileStat = await fs.stat(filePath);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }
  });

  it("syncs temp file and parent directory by default for text writes", async () => {
    const root = await tempRoot("fs-safe-json-");
    const filePath = path.join(root, "default-durable.txt");
    expect(await countSyncs(() => writeTextAtomic(filePath, "data"))).toBe(2);
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("data");
  });

  it("skips fsync when text writes opt out of durability", async () => {
    const root = await tempRoot("fs-safe-json-");
    const filePath = path.join(root, "store.json");
    await fs.writeFile(filePath, "old", "utf8");
    expect(await countSyncs(() => writeTextAtomic(filePath, "new", { durable: false }))).toBe(0);
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("new");
    const dirEntries = await fs.readdir(root);
    expect(dirEntries.some((entry) => entry.endsWith(".tmp"))).toBe(false);
  });

  it("waits for the text publication prerequisite with a complete custom-prefix stage", async () => {
    const root = await tempRoot("fs-safe-text-hook-");
    const filePath = path.join(root, "note.txt");
    const backupPath = path.join(root, "note.bak");
    await fs.writeFile(filePath, "old");
    const entered = Promise.withResolvers<void>();
    const prerequisite = Promise.withResolvers<void>();
    let stagedPath = "";
    const pending = writeTextAtomic(filePath, "new", {
      durable: false,
      trailingNewline: true,
      tempPrefix: ".note-stage",
      beforeRename: async ({ filePath: destination, tempPath }) => {
        expect(destination).toBe(filePath);
        stagedPath = tempPath;
        entered.resolve();
        await prerequisite.promise;
        await fs.copyFile(destination, backupPath);
      },
    });
    try {
      await Promise.race([entered.promise, pending]);
      expect(path.dirname(stagedPath)).toBe(root);
      expect(path.basename(stagedPath)).toMatch(/^\.note-stage\..+\.tmp$/);
      expect(await fs.readFile(stagedPath, "utf8")).toBe("new\n");
      expect(await fs.readFile(filePath, "utf8")).toBe("old");
    } finally {
      prerequisite.resolve();
      await pending;
    }
    expect(await fs.readFile(backupPath, "utf8")).toBe("old");
    expect(await fs.readFile(filePath, "utf8")).toBe("new\n");
    expect((await fs.readdir(root)).sort()).toEqual(["note.bak", "note.txt"]);
  });

  it("preserves the old text and removes its stage when the publication hook refuses", async () => {
    const root = await tempRoot("fs-safe-text-hook-refusal-");
    const filePath = path.join(root, "note.txt");
    await fs.writeFile(filePath, "old");
    const refusal = new Error("backup prerequisite failed");
    await expect(writeTextAtomic(filePath, "new", {
      durable: false,
      tempPrefix: ".note-stage",
      beforeRename: async () => { throw refusal; },
    })).rejects.toBe(refusal);
    expect(await fs.readFile(filePath, "utf8")).toBe("old");
    expect(await fs.readdir(root)).toEqual(["note.txt"]);
  });

  it("rejects a text hook's substituted stage without publishing or deleting it", async () => {
    const root = await tempRoot("fs-safe-text-hook-substitute-");
    const filePath = path.join(root, "note.txt");
    const movedPath = path.join(root, "owned-stage");
    await fs.writeFile(filePath, "old");
    let stagedPath = "";
    await expect(writeTextAtomic(filePath, "new", {
      durable: false,
      tempPrefix: ".note-stage",
      beforeRename: async ({ tempPath }) => {
        stagedPath = tempPath;
        await fs.rename(tempPath, movedPath);
        await fs.writeFile(tempPath, "substitute");
      },
    })).rejects.toMatchObject({ code: "path-mismatch" });
    expect(await fs.readFile(filePath, "utf8")).toBe("old");
    expect(await fs.readFile(movedPath, "utf8")).toBe("new");
    expect(await fs.readFile(stagedPath, "utf8")).toBe("substitute");
  });

  it.each(["", "../escape"])("rejects unsafe text stage prefix %j before publication", async tempPrefix => {
    const root = await tempRoot("fs-safe-text-prefix-");
    const filePath = path.join(root, "note.txt");
    await fs.writeFile(filePath, "old");
    await expect(writeTextAtomic(filePath, "new", { durable: false, tempPrefix }))
      .rejects.toMatchObject({ code: "invalid-path" });
    expect(await fs.readFile(filePath, "utf8")).toBe("old");
    expect(await fs.readdir(root)).toEqual(["note.txt"]);
  });

  it("threads durable option through JSON writes", async () => {
    const root = await tempRoot("fs-safe-json-");
    const filePath = path.join(root, "state.json");
    expect(await countSyncs(() => writeJson(filePath, { ok: true }, { durable: false }))).toBe(0);
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("{\n  \"ok\": true\n}");
  });

  it("separates nullable and durable read failure semantics", async () => {
    const root = await tempRoot("fs-safe-json-");
    const missing = path.join(root, "missing.json");
    const invalid = path.join(root, "invalid.json");
    await fs.writeFile(invalid, "{", "utf8");

    await expect(tryReadJson(missing)).resolves.toBeNull();
    await expect(tryReadJson(invalid)).resolves.toBeNull();
    await expect(readJsonIfExists(missing)).resolves.toBeNull();
    await expect(readJsonIfExists(invalid)).rejects.toMatchObject({
      name: "JsonFileReadError",
      reason: "parse",
    } satisfies Partial<JsonFileReadError>);
    expect(() => readJsonSync(invalid)).toThrow(JsonFileReadError);
  });

  it("does not retry initially missing nullable JSON reads", async () => {
    const root = await tempRoot("fs-safe-json-missing-");
    const missing = path.join(root, "missing.json");
    const lstatSpy = vi.spyOn(fsSync, "lstatSync");

    try {
      await expect(readJsonIfExists(missing)).resolves.toBeNull();
      await expect(tryReadJson(missing)).resolves.toBeNull();
      expect(lstatSpy.mock.calls.filter(([candidate]) => candidate === missing)).toHaveLength(2);
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it("does not follow symlink swaps while reading", async () => {
    const root = await tempRoot("fs-safe-json-swap-");
    const filePath = path.join(root, "state.json");
    const secretPath = path.join(root, "secret.json");
    await fs.writeFile(filePath, "{\"ok\":true}", "utf8");
    await fs.writeFile(secretPath, "{\"secret\":true}", "utf8");

    const originalLstat = fsSync.lstatSync.bind(fsSync);
    let swapped = false;
    const lstatSpy = vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stat = originalLstat(...args);
      if (!swapped && args[0] === filePath) {
        swapped = true;
        fsSync.rmSync(filePath, { force: true });
        fsSync.symlinkSync(secretPath, filePath);
      }
      return stat;
    });

    try {
      await expect(readJson(filePath)).rejects.toMatchObject({
        name: "JsonFileReadError",
        reason: "read",
      } satisfies Partial<JsonFileReadError>);
      await expect(tryReadJson(filePath)).resolves.toBeNull();
    } finally {
      lstatSpy.mockRestore();
    }
  });

  itPosix("replaces symlink leaves on sync writes", async () => {
    const root = await tempRoot("fs-safe-json-link-");
    const outsidePath = path.join(root, "outside.json");
    const linkPath = path.join(root, "state.json");
    await fs.writeFile(outsidePath, "{\"secret\":true}\n", "utf8");
    await fs.symlink(outsidePath, linkPath);

    writeJsonSync(linkPath, { ok: true });

    await expect(fs.readFile(outsidePath, "utf8")).resolves.toBe("{\"secret\":true}\n");
    await expect(fs.readFile(linkPath, "utf8")).resolves.toBe("{\n  \"ok\": true\n}\n");
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(false);
  });

  itPosix("keeps mode 0600 on the EPERM remove-and-retry fallback", async () => {
    const root = await tempRoot("fs-safe-json-fallback-mode-");
    const filePath = path.join(root, "state.json");
    await fs.writeFile(filePath, "{\"old\":true}\n", { mode: 0o644 });
    await fs.chmod(filePath, 0o644);
    const renameSync = fsSync.renameSync.bind(fsSync);
    let renames = 0;
    const rename = vi.spyOn(fsSync, "renameSync").mockImplementation((source, destination) => {
      renames += 1;
      if (renames === 1) {
        throw Object.assign(new Error("rename denied"), { code: "EPERM" });
      }
      renameSync(source, destination);
    });
    try {
      writeJsonSync(filePath, { ok: true });
    } finally {
      rename.mockRestore();
    }

    expect(renames).toBe(2);
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ ok: true });
  });

  it.each([12, 240])("writes filesystem-admitted %i-byte JSON basenames synchronously", async (length) => {
    const directory = await tempRoot("fs-safe-json-name-");
    const basename = `${"a".repeat(length - 5)}.json`;
    const filePath = path.join(directory, basename);
    await fs.writeFile(filePath, "original");
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("original");

    writeJsonSync(filePath, { replacement: true });

    await expect(fs.readFile(filePath, "utf8")).resolves.toBe('{\n  "replacement": true\n}\n');
    await expect(fs.readdir(directory)).resolves.toEqual([basename]);
  });

  it("serializes work through createAsyncLock", async () => {
    const lock = createAsyncLock();
    const events: string[] = [];
    let releaseFirst: (() => void) | undefined;

    const first = lock(async () => {
      events.push("first:start");
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      events.push("first:end");
      return 1;
    });
    const second = lock(async () => {
      events.push("second");
      return 2;
    });

    await Promise.resolve();
    expect(events).toEqual(["first:start"]);
    releaseFirst?.();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(events).toEqual(["first:start", "first:end", "second"]);
  });

  it("reads JSON objects through a root-bounded open", async () => {
    const root = await tempRoot("fs-safe-root-json-");
    await fs.writeFile(path.join(root, "config.json"), JSON.stringify({ name: "demo" }), "utf8");

    const result = readRootJsonObjectSync({
      rootDir: root,
      relativePath: "config.json",
      boundaryLabel: "test root",
      rejectHardlinks: true,
    });

    expect(result).toMatchObject({ ok: true, value: { name: "demo" } });
  });

  it("rejects invalid root-bounded JSON shapes and escapes", async () => {
    const root = await tempRoot("fs-safe-root-json-");
    const outside = path.join(path.dirname(root), `${path.basename(root)}.json`);
    await fs.writeFile(path.join(root, "array.json"), "[]", "utf8");
    await fs.writeFile(outside, JSON.stringify({ name: "outside" }), "utf8");
    try {
      expect(
        readRootJsonObjectSync({
          rootDir: root,
          relativePath: "array.json",
          boundaryLabel: "test root",
        }),
      ).toMatchObject({ ok: false, reason: "invalid" });
      expect(
        readRootJsonObjectSync({
          rootDir: root,
          relativePath: "../outside-root-json-test.json",
          boundaryLabel: "test root",
        }),
      ).toMatchObject({ ok: false, reason: "open" });
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  it("lets callers provide parser and validation for root-bounded structured files", async () => {
    const root = await tempRoot("fs-safe-root-structured-");
    await fs.writeFile(path.join(root, "config.txt"), "name=demo", "utf8");

    const result = readRootStructuredFileSync<{ name: string }>({
      rootDir: root,
      relativePath: "config.txt",
      boundaryLabel: "test root",
      parse: (raw) => ({ name: raw.split("=")[1]?.trim() }),
      validate: (value): value is { name: string } =>
        typeof value === "object" &&
        value !== null &&
        "name" in value &&
        typeof value.name === "string",
    });

    expect(result).toMatchObject({ ok: true, value: { name: "demo" } });
  });

  it("recovers readJson from a concurrent real atomic rewrite", async () => {
    const root = await tempRoot("fs-safe-json-retry-real-");
    const filePath = path.join(root, "paired.json");
    await writeTextAtomic(filePath, "{\"v\":0}");
    const originalOpen = fs.open.bind(fs);
    let rewriteInjected = false;
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (!rewriteInjected && args[0] === filePath) {
        rewriteInjected = true;
        // Replace the path after readRegularFile's pre-open lstat. The first
        // open observes a different inode, and readJson must recover on retry.
        await writeTextAtomic(filePath, "{\"v\":1}");
      }
      return await originalOpen(...args);
    });
    try {
      await expect(readJson<{ v: number }>(filePath)).resolves.toEqual({ v: 1 });
      expect(rewriteInjected).toBe(true);
    } finally {
      openSpy.mockRestore();
    }
  });

  it("surfaces JsonFileReadError when read races exceed retry budget", async () => {
    const root = await tempRoot("fs-safe-json-retry-exhaust-");
    const filePath = path.join(root, "paired.json");
    await writeTextAtomic(filePath, "{\"v\":0}");

    let racesInjected = 0;
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === filePath) {
        racesInjected += 1;
        throw new FsSafeError("path-mismatch", "injected read race");
      }
      return await originalOpen(...args);
    });

    try {
      await expect(readJson(filePath)).rejects.toMatchObject({
        name: "JsonFileReadError",
        reason: "read",
        cause: expect.objectContaining({ code: "path-mismatch" }),
      } satisfies Partial<JsonFileReadError>);
      expect(racesInjected).toBe(5);
    } finally {
      openSpy.mockRestore();
    }
  });
});

const readers = [
  { name: "readJson", read: readJson, lenient: false },
  { name: "readJsonIfExists", read: readJsonIfExists, lenient: false },
  { name: "tryReadJson", read: tryReadJson, lenient: true },
];
const outcomes = [
  { label: "transient EPERM", code: "EPERM", failures: 2, attempts: 3, succeeds: true },
  { label: "persistent EPERM", code: "EPERM", failures: Infinity, attempts: 5, succeeds: false },
  { label: "persistent EIO", code: "EIO", failures: Infinity, attempts: 1, succeeds: false },
];

it.each(readers.flatMap(reader => outcomes.map(outcome => ({ ...reader, ...outcome }))))(
  "$name preserves its $label retry policy and byte-cap snapshot",
  async ({ read, lenient, code, failures, attempts, succeeds }) => {
    const directory = await realRoot("fs-safe-json-retry-policy-");
    const filePath = path.join(directory, "state.json");
    const content = '{"ok":true}';
    await fs.writeFile(filePath, content);
    let capReads = 0;
    const options = {
      get maxBytes() {
        capReads += 1;
        return Buffer.byteLength(content);
      },
    };
    const failure = Object.assign(new Error("synthetic open failure"), { code });
    let opened = 0;
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === filePath) {
        opened += 1;
        // A pending read owns its admitted cap even if the caller changes options.
        Object.defineProperty(options, "maxBytes", { value: 0, configurable: true });
        if (opened <= failures) throw failure;
      }
      return await open(...args);
    });

    const pending = read(filePath, options);
    if (succeeds) await expect(pending).resolves.toEqual({ ok: true });
    else if (lenient) await expect(pending).resolves.toBeNull();
    else await expect(pending).rejects.toMatchObject({
      name: "JsonFileReadError", reason: "read", cause: failure,
    });
    expect(opened).toBe(attempts);
    expect(capReads).toBe(1);
    expect(await fs.readFile(filePath, "utf8")).toBe(content);
    expect(await fs.readdir(directory)).toEqual(["state.json"]);
  },
);
