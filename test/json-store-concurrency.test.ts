import fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { allowWindowsFilesystemStalls, itPosix, useRealTempDirs, useTempDirs } from "./helpers/vitest.js";
import {
  createJsonStore,
  type JsonFileStoreOptions,
  type JsonStore,
  type JsonStoreAdapter,
} from "../src/json-document-store.js";
import { jsonStore } from "../src/json-store.js";
import { deferred } from "./helpers/deferred.js";

type State = { count: number };
type Mutation = "update" | "updateOr" | "write";

allowWindowsFilesystemStalls();

const { tempRoot } = useTempDirs();
const { tempRoot: realRoot } = useRealTempDirs();

async function runMutation(
  store: JsonStore<State>,
  mutation: Mutation,
  count: number,
  onUpdate?: () => Promise<void>,
): Promise<void> {
  if (mutation === "write") {
    await store.write({ count });
    return;
  }
  const update = async (current: State | undefined): Promise<State> => {
    expect(current?.count ?? 0).toBe(count - 1);
    await onUpdate?.();
    return { count };
  };
  if (mutation === "update") {
    await store.update(update);
  } else {
    await store.updateOr({ count: 0 }, update);
  }
}

describe("jsonStore mutation serialization", () => {
  // Four real lock lifecycles and durable publications need Windows CI headroom.
  it("preserves every overlapping update from the issue reproduction", async () => {
    const root = await tempRoot("fs-safe-json-store-concurrent-");
    const filePath = path.join(root, "state.json");
    await jsonStore<State>({ filePath, lock: true }).write({ count: 0 });

    await Promise.all(
      [0, 1, 2].map(async (index) => {
        await delay(index * 5);
        await jsonStore<State>({ filePath, lock: true }).updateOr(
          { count: 0 },
          async (current) => {
            await delay(20);
            return { count: current.count + 1 };
          },
        );
      }),
    );

    await expect(jsonStore<State>({ filePath }).readRequired()).resolves.toEqual({ count: 3 });
  }, process.platform === "win32" ? 15_000 : undefined);

  it.each<readonly [Mutation, Mutation]>(
    (["update", "updateOr", "write"] as const).flatMap((first) =>
      (["update", "updateOr", "write"] as const).map((second) => [first, second] as const),
    ),
  )("serializes overlapping %s then %s calls", async (firstMutation, secondMutation) => {
    const root = await tempRoot("fs-safe-json-store-pairs-");
    const filePath = path.join(root, "state.json");
    let stored: State | undefined = { count: 0 };
    const firstEntered = deferred();
    const releaseFirst = deferred();
    let secondEntered = false;

    const adapter = (
      onRead: () => Promise<void>,
      onWrite: () => Promise<void>,
    ): JsonStoreAdapter<State> => ({
      filePath,
      readIfExists: async () => {
        await onRead();
        return stored && { ...stored };
      },
      readRequired: async () => {
        await onRead();
        if (!stored) throw new Error("missing test state");
        return { ...stored };
      },
      write: async (value) => {
        await onWrite();
        stored = { ...value };
      },
    });

    const pause = async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
    };
    const markSecond = async () => { secondEntered = true; };
    const firstStore = createJsonStore(adapter(async () => {}, async () => {
      if (firstMutation === "write") await pause();
    }), { lock: true });
    const secondStore = createJsonStore(adapter(markSecond, markSecond), { lock: true });

    const first = runMutation(firstStore, firstMutation, 1, pause);
    await firstEntered.promise;
    const second = runMutation(secondStore, secondMutation, 2);
    try {
      await delay(10);
      expect(secondEntered).toBe(false);
    } finally {
      releaseFirst.resolve();
    }
    await Promise.all([first, second]);
    expect(stored).toEqual({ count: 2 });
  });

  itPosix("shares one queue across canonical parent aliases", async () => {
    const root = await tempRoot("fs-safe-json-store-alias-");
    const realDir = path.join(root, "real");
    const aliasDir = path.join(root, "alias");
    await fsp.mkdir(realDir);
    await fsp.symlink(realDir, aliasDir, "dir");
    let stored: State | undefined = { count: 0 };
    let aliasRead = false;
    const firstEntered = deferred();
    const releaseFirst = deferred();
    const adapter = (filePath: string, onRead: () => void): JsonStoreAdapter<State> => ({
      filePath,
      readIfExists: async () => {
        onRead();
        return stored && { ...stored };
      },
      readRequired: async () => {
        onRead();
        if (!stored) throw new Error("missing test state");
        return { ...stored };
      },
      write: async (value) => {
        stored = { ...value };
      },
    });
    const realStore = createJsonStore(adapter(path.join(realDir, "state.json"), () => undefined));
    const aliasStore = createJsonStore(
      adapter(path.join(aliasDir, "state.json"), () => {
        aliasRead = true;
      }),
    );

    const first = realStore.update(async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
      return { count: 1 };
    });
    await firstEntered.promise;
    const second = aliasStore.update((current) => ({ count: (current?.count ?? 0) + 1 }));
    try {
      await delay(10);
      expect(aliasRead).toBe(false);
    } finally {
      releaseFirst.resolve();
    }
    await Promise.all([first, second]);
    expect(stored).toEqual({ count: 2 });
  });

  it("rejects nested updates with a typed error across a queueMicrotask boundary", async () => {
    const root = await tempRoot("fs-safe-json-store-reentrant-");
    const filePath = path.join(root, "state.json");
    const store = jsonStore<State>({ filePath, lock: true });
    await store.write({ count: 0 });

    const nested = store.update(async () =>
      await new Promise<State>((resolve, reject) => {
        queueMicrotask(() => {
          void store.update((current) => ({ count: (current?.count ?? 0) + 1 })).then(resolve, reject);
        });
      }),
    );

    await expect(nested).rejects.toMatchObject({
      name: "FsSafeError",
      code: "store-reentrant-update",
      message: expect.stringContaining("return the complete next value from the outer update"),
    });
    await expect(store.readRequired()).resolves.toEqual({ count: 0 });
  });

  it("allows callback-scheduled mutations after the outer update has finished", async () => {
    const root = await tempRoot("fs-safe-json-store-deferred-");
    const filePath = path.join(root, "state.json");
    const store = jsonStore<State>({ filePath, lock: true });
    await store.write({ count: 0 });
    const startDeferredMutation = deferred();
    let deferredMutation!: Promise<void>;

    await store.update(() => {
      deferredMutation = startDeferredMutation.promise.then(async () => {
        await store.write({ count: 2 });
      });
      return { count: 1 };
    });
    startDeferredMutation.resolve();

    await expect(deferredMutation).resolves.toBeUndefined();
    await expect(store.readRequired()).resolves.toEqual({ count: 2 });
  });
});

describe("JsonStore per-mutation policy snapshots", () => {
  it.each(["write", "update", "updateOr"] as const)("captures %s before queueing and refreshes for later operations", async method => {
    const rootDir = await realRoot("fs-safe-json-policy-");
    let durable = false;
    let trailingNewline = false;
    const reads = { durable: 0, trailingNewline: 0 };
    const options: JsonFileStoreOptions = Object.create({
      get durable() { expect(this).toBe(options); reads.durable++; return durable; },
      get trailingNewline() { expect(this).toBe(options); reads.trailingNewline++; return trailingNewline; },
      get unused(): never { throw new Error("unused getter"); },
    });
    const started = deferred();
    const release = deferred();
    let current: number | undefined;
    const written: Array<{ value: number; durable?: boolean; trailingNewline?: boolean }> = [];
    const adapter: JsonStoreAdapter<number> = {
      filePath: path.join(rootDir, "state.json"),
      async readIfExists() { expect(this).toBe(adapter); return current; },
      async readRequired() { return current!; },
      async write(value, policy) {
        expect(this).toBe(adapter);
        written.push({ value, ...policy });
        current = value;
      },
    };
    const store = createJsonStore(adapter, options);
    const blocker = createJsonStore(adapter).update(async () => {
      started.resolve();
      await release.promise;
      return 0;
    });
    await started.promise;
    const run = vi.fn(function (this: unknown, value: number | undefined) {
      expect(this).toBeUndefined();
      expect(value).toBe(0);
      durable = true;
      trailingNewline = true;
      return 1;
    });
    const pending = method === "write" ? store.write(1)
      : method === "update" ? store.update(run) : store.updateOr(0, run);
    expect(reads).toEqual({ durable: 1, trailingNewline: 1 });
    durable = true;
    trailingNewline = true;
    release.resolve();
    await blocker;
    await pending;
    expect(written[1]).toEqual({ value: 1, durable: false, trailingNewline: false });
    expect(run).toHaveBeenCalledTimes(method === "write" ? 0 : 1);
    await store.write(2);
    expect(written[2]).toEqual({ value: 2, durable: true, trailingNewline: true });
    expect(reads).toEqual({ durable: 2, trailingNewline: 2 });
  });

  it.each(["update", "updateOr"] as const)("captures %s before the read and async update callback", async method => {
    const rootDir = await realRoot("fs-safe-json-update-policy-");
    const options = { durable: false, trailingNewline: false };
    const write = vi.fn(async () => {});
    const store = createJsonStore<number>({
      filePath: path.join(rootDir, "state.json"),
      async readIfExists() { options.durable = true; return undefined; },
      async readRequired() { return 0; },
      write,
    }, options);
    const run = async () => { await Promise.resolve(); options.trailingNewline = true; return 1; };
    if (method === "update") await store.update(run);
    else await store.updateOr(0, run);
    expect(write).toHaveBeenCalledExactlyOnceWith(1, { durable: false, trailingNewline: false });
  });
});
