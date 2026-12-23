import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { failDirectoryClose, observeStreams, onDirectoryOpen } from "./root-directory-stream-fixture.js";
import { root } from "../src/root.js";
import { useSuiteFixture } from "./helpers/suite-fixture.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => vi.restoreAllMocks());

function observeChildMetadata(directory: string, afterRead?: (name: string) => void): string[] {
  const names: string[] = [];
  const observe = (candidate: fsSync.PathLike) => {
    if (path.dirname(String(candidate)) === directory) names.push(path.basename(String(candidate)));
  };
  const sync = fsSync.lstatSync.bind(fsSync);
  vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
    observe(args[0]);
    const result = sync(...args);
    if (path.dirname(String(args[0])) === directory) afterRead?.(path.basename(String(args[0])));
    return result;
  });
  const lstatAsync = fs.lstat.bind(fs);
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    observe(args[0]);
    const result = await lstatAsync(...args);
    if (path.dirname(String(args[0])) === directory) afterRead?.(path.basename(String(args[0])));
    return result;
  });
  return names;
}

for (const [starts, file, expected, title] of [
  [["", ".", "./", "sub/..", "sub/../", "./sub/.."], "entry", ["entry", "sub"], "normalizes the starting spelling %j once"],
  [["sub", "sub/", "sub///", "./sub", "sub/../sub"], "sub/entry", ["sub/entry"], "keeps children beneath %j"],
] as const) {
  it.each(starts)(title, async start => {
    const directory = await tempRoot("fs-safe-walk-prefix-");
    await fs.mkdir(path.join(directory, "sub"));
    await fs.writeFile(path.join(directory, file), "x");
    const capability = await root(directory);
    const entries = await Array.fromAsync(capability.walk(start, { symlinkPolicy: "skip" }));
    expect(entries.map(entry => entry.relativePath)).toEqual(expected);
  });
}

it.each([0, 2, 5])("bounds metadata to %i examined entries without changing sorted truncation", async (maxEntries) => {
  const directory = await tempRoot("fs-safe-walk-budget-");
  const names = ["e", "d", "c", "b", "a"];
  await Promise.all(names.map(name => fs.writeFile(path.join(directory, name), name)));
  const capability = await root(directory);
  const observed = observeChildMetadata(directory);
  const entries = await Array.fromAsync(capability.walk("", { symlinkPolicy: "skip", maxEntries }));
  const sorted = names.toSorted();
  expect(entries).toEqual([
    ...sorted.slice(0, maxEntries).map(relativePath => ({ relativePath, kind: "file", size: 1 })),
    ...(maxEntries < names.length ? [{ relativePath: sorted[maxEntries], kind: "truncated", size: 0 }] : []),
  ]);
  expect(observed).toEqual(sorted.slice(0, maxEntries));
});

it("returns globally smallest names even when the directory stream starts with the largest", async () => {
  const directory = await tempRoot("fs-safe-walk-global-order-");
  const names = ["z", "y", "x", "b", "a"];
  for (const name of names) await fs.writeFile(path.join(directory, name), name);
  const capability = await root(directory);
  // Both enumeration APIs expose the same reversed order. Sorting only the
  // first budget+one names would incorrectly return x/y instead of a/b.
  vi.spyOn(fs, "readdir").mockResolvedValue(names.map(name => Buffer.from(name)) as never);
  let index = 0;
  const read = () => index < names.length ? { name: Buffer.from(names[index++]!) } : null;
  vi.spyOn(fs, "opendir").mockResolvedValue({
    read: async () => read(), readSync: read, close: async () => {},
  } as unknown as fsSync.Dir);
  expect(await Array.fromAsync(capability.walk("", { order: "sorted", symlinkPolicy: "skip", maxEntries: 2 })))
    .toEqual([
      { relativePath: "a", kind: "file", size: 1 },
      { relativePath: "b", kind: "file", size: 1 },
      { relativePath: "x", kind: "truncated", size: 0 },
    ]);
});

it.each([0, 2, 5])("reads only %i entries and one lookahead in filesystem order", async (maxEntries) => {
  const directory = await tempRoot("fs-safe-walk-stream-budget-");
  const names = ["a", "b", "c", "d", "e"];
  await Promise.all(names.map(name => fs.writeFile(path.join(directory, name), name)));
  const capability = await root(directory);
  const observed = observeChildMetadata(directory);
  const readdir = vi.spyOn(fs, "readdir");
  const calls = observeStreams();
  const entries = await Array.fromAsync(capability.walk("", { symlinkPolicy: "skip", order: "filesystem", maxEntries }));
  expect(readdir).not.toHaveBeenCalled();
  expect(calls.read).toBe(maxEntries + 1);
  expect(calls.close).toBe(1);
  expect(observed).toHaveLength(maxEntries);
  expect(entries.filter(entry => entry.kind === "file").map(entry => entry.relativePath)).toEqual(observed);
  expect(entries.filter(entry => entry.kind === "truncated")).toHaveLength(maxEntries < names.length ? 1 : 0);
});

it.each(["break", "abort", "limit-error", "filter-error"] as const)("closes directory streams on %s", async (outcome) => {
  const directory = await tempRoot("fs-safe-walk-stream-close-");
  await fs.writeFile(path.join(directory, "a"), "a");
  await fs.writeFile(path.join(directory, "b"), "b");
  const capability = await root(directory);
  const calls = observeStreams();
  const controller = new AbortController();
  const observed: string[] = [];
  const consume = async () => {
    for await (const entry of capability.walk("", {
      symlinkPolicy: "skip", order: "filesystem", signal: controller.signal,
      maxEntries: outcome === "limit-error" ? 1 : undefined,
      limitBehavior: "throw",
      entryFilter: () => {
        if (outcome === "filter-error") throw new Error("filter failed");
        return "include";
      },
    })) {
      observed.push(entry.relativePath);
      if (outcome === "break") break;
      if (outcome === "abort") controller.abort();
    }
  };
  if (outcome === "break") await consume();
  else await expect(consume()).rejects.toMatchObject(
    outcome === "abort" ? { name: "AbortError" }
      : outcome === "limit-error" ? { code: "too-large" }
        : { message: "filter failed" },
  );
  expect(calls.close).toBe(1);
  expect(observed).toHaveLength(outcome === "filter-error" ? 0 : 1);
  expect(calls.read).toBe(outcome === "limit-error" ? 2 : 1);
});

it("rejects a directory replaced across filesystem iterator yields", async () => {
  const directory = await tempRoot("fs-safe-walk-directory-swap-");
  const nested = path.join(directory, "nested");
  await fs.mkdir(nested);
  await fs.writeFile(path.join(nested, "a"), "original");
  await fs.writeFile(path.join(nested, "b"), "original");
  const capability = await root(directory);
  const iterator = capability.walk("nested", { order: "filesystem", symlinkPolicy: "skip", maxEntries: 2 });
  expect((await iterator.next()).value).toMatchObject({ kind: "file", size: 8 });
  await fs.rename(nested, path.join(directory, "moved"));
  await fs.mkdir(nested);
  await fs.writeFile(path.join(nested, "a"), "replacement");
  await fs.writeFile(path.join(nested, "b"), "replacement");
  await expect(iterator.next()).rejects.toMatchObject({ code: "path-mismatch" });
});

it.for(["sorted", "filesystem"] as const)("preserves filesystem-supported case aliases in %s order", async (order, context) => {
  const directory = await tempRoot("fs-safe-walk-case-");
  await fs.mkdir(path.join(directory, "nested"));
  await fs.writeFile(path.join(directory, "nested", "value"), "value");
  try {
    await fs.stat(path.join(directory, "NESTED"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    context.skip("fixture filesystem is case-sensitive");
    return;
  }
  const capability = await root(directory);
  const entries = await Array.fromAsync(capability.walk("NESTED", { order, symlinkPolicy: "skip" }));
  expect(entries).toEqual([{ relativePath: "NESTED/value", kind: "file", size: 5 }]);
});

it("does not inspect a directory's unused suffix after the caller stops iteration", async () => {
  const directory = await tempRoot("fs-safe-walk-break-");
  await fs.writeFile(path.join(directory, "a"), "a");
  await fs.writeFile(path.join(directory, "z"), "z");
  const capability = await root(directory);
  const observed = observeChildMetadata(directory);
  let firstName: string | undefined;
  for await (const entry of capability.walk("", { order: "filesystem", symlinkPolicy: "skip", maxEntries: 2 })) {
    expect(entry).toMatchObject({ kind: "file", size: 1 });
    expect(["a", "z"]).toContain(entry.relativePath);
    firstName = entry.relativePath;
    break;
  }
  expect(observed).toEqual([firstName]);
});

it.each([
  { name: "child", first: "a", sibling: "z", symlinkPolicy: "skip" },
  { name: "followed directory symlink", first: "a-alias", sibling: "m-sibling", symlinkPolicy: "follow-within-root" },
] as const)("stops parent metadata after a $name consumes the budget", async ({ first, sibling, symlinkPolicy }) => {
  const directory = await tempRoot("fs-safe-walk-nested-budget-");
  const target = path.join(directory, symlinkPolicy === "skip" ? first : "target");
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "child"), "value");
  if (symlinkPolicy === "follow-within-root") {
    await fs.symlink(target, path.join(directory, first), process.platform === "win32" ? "junction" : "dir");
  }
  await fs.writeFile(path.join(directory, sibling), "unused");
  const capability = await root(directory);
  const observed = observeChildMetadata(directory);
  const entries = await Array.fromAsync(capability.walk("", { symlinkPolicy, maxEntries: 2 }));
  expect(entries.map(({ relativePath, kind }) => ({ relativePath, kind }))).toEqual([
    { relativePath: first, kind: "directory" },
    { relativePath: `${first}/child`, kind: "file" },
    { relativePath: sibling, kind: "truncated" },
  ]);
  expect(observed).not.toContain(sibling);
});

it("stops at skipped symlinks before observing the following batch", async () => {
  const directory = await tempRoot("fs-safe-walk-skipped-link-batch-");
  const target = path.join(directory, "target");
  await fs.mkdir(target);
  await fs.symlink(target, path.join(directory, "a-alias"), process.platform === "win32" ? "junction" : "dir");
  const sibling = path.join(directory, "m-sibling");
  await fs.writeFile(sibling, "old");
  const capability = await root(directory);
  observeChildMetadata(directory, (name) => {
    if (name === "a-alias") queueMicrotask(() => fsSync.writeFileSync(sibling, "updated"));
  });
  const entries = await Array.fromAsync(capability.walk("", { symlinkPolicy: "skip", maxEntries: 2 }));
  expect(entries).toEqual([
    { relativePath: "m-sibling", kind: "file", size: 7 },
    { relativePath: "target", kind: "truncated", size: 0 },
  ]);
});

it.each([undefined, 2])("reuses prepared sorted metadata with an entry budget of %s", async (maxEntries) => {
  const directory = await tempRoot("fs-safe-walk-snapshot-");
  await fs.writeFile(path.join(directory, "a"), "a");
  await fs.writeFile(path.join(directory, "b"), "before");
  const capability = await root(directory);
  const iterator = capability.walk("", { symlinkPolicy: "skip", maxEntries });
  expect((await iterator.next()).value).toEqual({ relativePath: "a", kind: "file", size: 1 });
  await fs.writeFile(path.join(directory, "b"), "changed after the listing");
  expect((await iterator.next()).value).toEqual({ relativePath: "b", kind: "file", size: 6 });
  expect((await iterator.next()).done).toBe(true);
});

it.each(["between-yields", "during-metadata", "symlink-root", "ancestor-alias"] as const)(
  "retains root replacement rejection %s with an identical listing receipt",
  async (phase) => {
    const container = await tempRoot("fs-safe-walk-root-receipt-");
    const directory = path.join(container, "parent", "root");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "a"), "a");
    await fs.writeFile(path.join(directory, "b"), "b");
    const original = await fs.stat(directory, { bigint: true });
    const capability = await root(directory);
    const replace = async () => {
      if (phase === "ancestor-alias") {
        const parent = path.dirname(directory);
        const moved = path.join(container, "moved-parent");
        await fs.rename(parent, moved);
        await fs.symlink(moved, parent, process.platform === "win32" ? "junction" : "dir");
        return;
      }
      const moved = path.join(container, "moved");
      await fs.rename(directory, moved);
      if (phase === "symlink-root") {
        await fs.symlink(moved, directory, process.platform === "win32" ? "junction" : "dir");
      } else {
        await fs.mkdir(directory);
      }
    };
    const iterator = capability.walk("", {
      order: phase === "during-metadata" ? "sorted" : "filesystem", symlinkPolicy: "skip", maxEntries: 2,
    });
    try {
      if (phase === "during-metadata") {
        observeChildMetadata(directory, (name) => {
          if (name === "a") {
            fsSync.renameSync(directory, path.join(container, "moved"));
            fsSync.mkdirSync(directory);
            fsSync.writeFileSync(path.join(directory, "b"), "replacement");
          }
        });
      } else {
        const first = (await iterator.next()).value;
        expect(first).toMatchObject({ kind: "file", size: 1 });
        expect(["a", "b"]).toContain(first.relativePath);
        try {
          await replace();
        } catch (error) {
          const failure = error as NodeJS.ErrnoException;
          if (phase !== "ancestor-alias" || process.platform !== "win32" ||
            failure.syscall !== "rename" || !["EPERM", "EACCES"].includes(failure.code ?? "")) throw error;
          expect(failure).toMatchObject({ code: expect.stringMatching(/^(?:EPERM|EACCES)$/), syscall: "rename" });
          const unchanged = await fs.stat(directory, { bigint: true });
          expect({ dev: unchanged.dev, ino: unchanged.ino }).toEqual({ dev: original.dev, ino: original.ino });
          expect(await fs.readdir(container)).toEqual(["parent"]);
          expect((await iterator.next()).value).toEqual({
            relativePath: first.relativePath === "a" ? "b" : "a", kind: "file", size: 1,
          });
          expect((await iterator.next()).done).toBe(true);
          return;
        }
      }
      await expect(iterator.next()).rejects.toMatchObject({ code: "path-mismatch" });
    } finally {
      await iterator.return();
    }
  },
);

it("counts failed metadata reads before reporting a skipped subtree", async () => {
  const directory = await tempRoot("fs-safe-walk-failed-entry-budget-");
  await fs.mkdir(path.join(directory, "a"));
  await fs.writeFile(path.join(directory, "a", "a-good"), "value");
  await fs.writeFile(path.join(directory, "a", "b-broken"), "value");
  await fs.writeFile(path.join(directory, "z"), "unused");
  const capability = await root(directory);
  observeChildMetadata(path.join(directory, "a"), (name) => {
    if (name === "b-broken") {
      throw Object.assign(new Error("metadata unavailable"), { code: "EACCES" });
    }
  });
  const entries = await Array.fromAsync(capability.walk("", {
    symlinkPolicy: "skip", maxEntries: 3, onDirectoryError: "skip-and-report",
  }));
  expect(entries.map(({ relativePath, kind }) => ({ relativePath, kind }))).toEqual([
    { relativePath: "a", kind: "directory" },
    { relativePath: "a/a-good", kind: "file" },
    { relativePath: "a", kind: "directory-error" },
    { relativePath: "z", kind: "truncated" },
  ]);
});

it.each([
  "setup-abort", "setup-error", "read-abort", "read-error", "filter-error", "filter-undefined",
  "async-filter-error", "async-filter-undefined", "async-filter-abort",
  "close-only", "iterator-return", "iterator-throw", "iterator-throw-undefined",
] as const)(
  "retains walk and close failures after %s",
  async (phase) => {
    const directory = await tempRoot("fs-safe-walk-close-failure-");
    await fs.writeFile(path.join(directory, "entry"), "value");
    const capability = await root(directory);
    const controller = new AbortController();
    const primaryFailure = phase.endsWith("undefined") ? undefined : new Error(`${phase} failed`);
    const closeFailure = new Error("directory close failed");
    let closeAttempts = 0;
    onDirectoryOpen(handle => {
      failDirectoryClose(handle, closeFailure, () => { closeAttempts += 1; });
      if (phase === "setup-abort") controller.abort(primaryFailure);
      if (phase === "setup-error") {
        vi.spyOn(fsSync, "lstatSync").mockImplementationOnce(() => { throw primaryFailure; });
      }
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation(async () => {
        if (phase === "read-error") throw primaryFailure;
        const entry = await read();
        if (phase === "read-abort") controller.abort(primaryFailure);
        return entry;
      });
    });

    const iterator = capability.walk("", {
      order: "filesystem",
      symlinkPolicy: "skip",
      signal: controller.signal,
      onDirectoryError: phase.endsWith("abort") || phase.startsWith("async-filter-") ? "skip-and-report" : "throw",
      entryFilter: () => {
        if (phase === "filter-error" || phase === "filter-undefined") throw primaryFailure;
        if (phase.startsWith("async-filter-")) {
          return Promise.resolve().then(() => {
            if (phase === "async-filter-abort") {
              controller.abort(primaryFailure);
              return "include" as const;
            }
            throw primaryFailure;
          });
        }
        return "include";
      },
    });
    if (phase.startsWith("iterator-")) {
      expect((await iterator.next()).value).toMatchObject({ kind: "file", size: 5 });
      if (phase === "iterator-return") {
        await expect(iterator.return()).rejects.toBe(closeFailure);
      } else {
        await expect(iterator.throw(primaryFailure)).rejects.toMatchObject({
          name: "SuppressedError", error: closeFailure, suppressed: primaryFailure,
        });
      }
    } else if (phase === "close-only") {
      await expect(Array.fromAsync(iterator)).rejects.toBe(closeFailure);
    } else {
      await expect(Array.fromAsync(iterator)).rejects.toMatchObject({
        name: "SuppressedError",
        error: closeFailure,
        suppressed: phase === "setup-error" ? { code: "path-mismatch", cause: primaryFailure } : primaryFailure,
      });
    }
    await iterator.return();
    expect(closeAttempts).toBe(1);
  },
);

describe("budgeted walk event-loop cancellation", () => {
  let directory: string | undefined;
  const count = 256;
  const run = useSuiteFixture(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "fs-safe-walk-timer-"));
    directory = await fs.realpath(directory);
    const writes = await Promise.allSettled(Array.from({ length: count }, (_, index) =>
      fs.writeFile(path.join(directory!, String(index).padStart(3, "0")), "value")));
    for (const result of writes) {
      if (result.status === "rejected") throw result.reason;
    }
    return { directory, capability: await root(directory) };
  }, async () => {
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });

  it("lets event-loop cancellation interrupt a complete budgeted scan before the unused suffix", () => run(async ({ directory, capability }) => {
    const observed = observeChildMetadata(directory);
    const controller = new AbortController();
    const reason = new Error("cancelled from a timer");
    let timer: ReturnType<typeof setImmediate> | undefined;
    let yielded = 0;
    const consume = async () => {
      for await (const _entry of capability.walk("", {
        symlinkPolicy: "skip", maxEntries: count, signal: controller.signal,
      })) {
        yielded += 1;
        timer ??= setImmediate(() => controller.abort(reason));
      }
    };
    try {
      await expect(consume()).rejects.toBe(reason);
      expect(yielded).toBeGreaterThan(0);
      expect(observed.length).toBeLessThan(count);
    } finally {
      clearImmediate(timer);
    }
  }));
});
