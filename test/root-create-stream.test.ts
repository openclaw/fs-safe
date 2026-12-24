import { routeDarwinFlushToNode } from "./helpers/darwin-flush.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureFsSafeNative, root, type RootCreateStreamOptions } from "../src/index.js";
import { __resetNativeLoaderForTest } from "../src/native.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { hasPrivateCreationNative } from "./helpers/private-creation-native.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const nativeAvailable = Boolean(loadTestNative("required-env"));
const modes = nativeAvailable ? ["off", "require"] as const : ["off"] as const;
afterEach(() => {
  vi.restoreAllMocks();
  configureFsSafeNative({ mode: "auto" });
  __resetNativeLoaderForTest();
  __setFsSafeTestHooksForTest();
});

async function createRoot(mode: "off" | "require", defaults?: Parameters<typeof root>[1]) {
  configureFsSafeNative({ mode });
  const directory = await tempRoot("fs-safe-create-stream-");
  return defaults === undefined ? await root(directory) : await root(directory, defaults);
}

async function* chunks(...values: string[]): AsyncGenerator<Uint8Array> {
  for (const value of values) yield new TextEncoder().encode(value);
}

describe.each(modes)("streamed Root.create (native %s)", (mode) => {
  const workspace = (defaults: Parameters<typeof root>[1] = {}) => createRoot(mode, defaults);

  it("publishes complete bytes only after the producer finishes and preserves the requested mode", async () => {
    const capability = await workspace({ durable: false });
    const target = path.join(capability.rootReal, "nested/file");
    async function* input() {
      yield new Uint8Array([0, 1, 2]);
      await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      yield Buffer.from("complete");
      await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await capability.create("nested/file", input(), { mode: 0o640 });
    expect(await fs.readFile(target)).toEqual(Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("complete")]));
    if (process.platform !== "win32") expect((await fs.stat(target)).mode & 0o777).toBe(0o640);
    expect((await fs.stat(target)).nlink).toBe(1);
    expect(await fs.readdir(path.dirname(target))).toEqual(["file"]);
  });

  it.each([2, 3])("bounds a reused Uint8Array view by intrinsic bytes at cap %s", async maxBytes => {
    const capability = await workspace({ durable: false });
    const backing = new Uint8Array([90, 1, 2, 3, 91]);
    const chunk = new Uint8Array(backing.buffer, 1, 3);
    Object.defineProperties(chunk, {
      length: { value: 0 }, byteLength: { value: NaN },
      buffer: { get() { throw new Error("shadowed buffer"); } },
    });
    let closed = false;
    async function* input() { try { yield chunk; } finally { closed = true; } }
    const pending = capability.create("file", input(), { maxBytes });
    if (maxBytes === 2) {
      await expect(pending).rejects.toMatchObject({ code: "too-large" });
      expect(await fs.readdir(capability.rootReal)).toEqual([]);
    } else {
      await pending;
      expect(await fs.readFile(path.join(capability.rootReal, "file"))).toEqual(Buffer.from([1, 2, 3]));
    }
    expect(closed).toBe(true);
  });

  it.each(["existing", "competing"])("preserves a %s destination", async (scenario) => {
    const capability = await workspace();
    const target = path.join(capability.rootReal, "file");
    let consumed = false;
    if (scenario === "existing") await fs.writeFile(target, "winner");
    async function* input() {
      consumed = true;
      yield Buffer.from("replacement");
      await fs.writeFile(target, "winner", { flag: "wx" });
    }
    const indeterminate = scenario === "competing" && mode === "require";
    await expect(capability.create("file", input())).rejects.toMatchObject(indeterminate && process.platform !== "win32" ? {
      cause: {
        name: "SuppressedError",
        error: { code: "not-removable", details: { publication: { status: "indeterminate" } } },
        suppressed: { code: "already-exists", details: { publication: { status: "indeterminate" } } },
      },
    } : indeterminate ? {
      code: "already-exists",
      details: { publication: { status: "indeterminate" }, cleanup: { status: "preserved" } },
    } : { code: "already-exists" });
    expect(consumed).toBe(scenario === "competing");
    expect(await fs.readFile(target, "utf8")).toBe("winner");
    const names = await fs.readdir(capability.rootReal);
    if (indeterminate) {
      expect(names).toHaveLength(2);
      const stage = names.find(name => name !== "file")!;
      expect(stage).toMatch(/^\.fs-safe-.*\.tmp$/);
      expect(await fs.readFile(path.join(capability.rootReal, stage), "utf8")).toBe("replacement");
    } else {
      expect(names).toEqual(["file"]);
    }
  });

  it.each([0, 3])("enforces the Root byte budget of %s across chunks and closes the producer", async (maxBytes) => {
    const capability = await workspace({ maxBytes });
    let closed = false;
    async function* input() {
      try {
        yield Buffer.from("12");
        yield Buffer.from("34");
      } finally {
        closed = true;
      }
    }
    await expect(capability.create("file", input(), { maxBytes: undefined })).rejects.toMatchObject({ code: "too-large" });
    expect(closed).toBe(true);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
    await capability.create("file", chunks("12", "34"), { maxBytes: 4 });
    expect(await fs.readFile(path.join(capability.rootReal, "file"), "utf8")).toBe("1234");
  });

  it("closes a producer whose next call rejects and preserves its error", async () => {
    const capability = await workspace();
    const failure = new Error("synthetic SQLite chunk lookup failed");
    let closed = false;
    const input: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => { throw failure; },
          return: async () => { closed = true; return { done: true, value: undefined }; },
        };
      },
    };
    await expect(capability.create("file", input)).rejects.toBe(failure);
    expect(closed).toBe(true);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });

  it("waits for a pending producer pull and its close before settling cancellation", async () => {
    const capability = await workspace();
    const controller = new AbortController();
    const failure = new Error("synthetic cancellation");
    const entered = Promise.withResolvers<void>();
    const releasePull = Promise.withResolvers<IteratorResult<Uint8Array>>();
    const closing = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    let settled = false;
    const input: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => { entered.resolve(); return releasePull.promise; },
          return: async () => {
            closing.resolve();
            await releaseClose.promise;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const pending = capability.create("file", input, { signal: controller.signal });
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await entered.promise;
    controller.abort(failure);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    releasePull.resolve({ done: false, value: Buffer.from("late") });
    await closing.promise;
    expect(settled).toBe(false);
    releaseClose.resolve();
    await expect(pending).rejects.toBe(failure);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });

  it("checks current authority after a producer wait and removes only its unpublished stage", async () => {
    const capability = await workspace();
    const failure = new Error("synthetic expired lease");
    let authorized = true;
    async function* input() {
      yield Buffer.from("first");
      authorized = false;
      yield Buffer.from("unauthorized");
    }
    await expect(capability.create("file", input(), {
      assertBeforeMutation: () => { if (!authorized) throw failure; },
    })).rejects.toBe(failure);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });

  it("refuses invalid budgets and already aborted signals before pulling or creating parents", async () => {
    const capability = await workspace();
    const failure = new Error("synthetic pre-abort");
    let consumed = false;
    async function* input() { consumed = true; yield Buffer.from("unused"); }
    await expect(capability.create("nested/file", input(), { maxBytes: -1 })).rejects.toBeInstanceOf(RangeError);
    await expect(capability.create("nested/file", input(), { signal: AbortSignal.abort(failure) })).rejects.toBe(failure);
    expect(consumed).toBe(false);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });

  it("retains denied-path and parent-symlink policies before consuming input", async () => {
    const capability = await workspace({ mutationSymlinks: "reject" });
    const target = path.join(capability.rootReal, "denied");
    let consumed = false;
    async function* input() { consumed = true; yield Buffer.from("unused"); }
    await expect(capability.create("denied", input(), { denyMutations: { paths: [target] } }))
      .rejects.toMatchObject({ code: "denied-path" });
    await expect(capability.create("../outside", input())).rejects.toMatchObject({ code: "path-alias" });
    expect(consumed).toBe(false);
    await fs.mkdir(path.join(capability.rootReal, "actual"));
    await fs.symlink(path.join(capability.rootReal, "actual"), path.join(capability.rootReal, "alias"), process.platform === "win32" ? "junction" : "dir");
    await expect(capability.create("alias/file", input())).rejects.toMatchObject({ code: "symlink" });
    expect(consumed).toBe(false);
    await capability.create("alias/file", chunks("contained"), { mutationSymlinks: "follow-parents-within-root" });
    expect(await fs.readFile(path.join(capability.rootReal, "actual/file"), "utf8")).toBe("contained");
  });
});

it("preserves a published destination when later verification fails", async () => {
  configureFsSafeNative({ mode: "off" });
  const capability = await root(await tempRoot("fs-safe-create-stream-published-"));
  const failure = new Error("synthetic post-publication failure");
  __setFsSafeTestHooksForTest({ afterPinnedWriteFallbackRename: async () => { throw failure; } });
  await expect(capability.create("file", chunks("complete"))).rejects.toBeTruthy();
  expect(await fs.readFile(path.join(capability.rootReal, "file"), "utf8")).toBe("complete");
  expect(await fs.readdir(capability.rootReal)).toEqual(["file"]);
});

function pausedInput() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let closed = false;
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    get closed() { return closed; },
    stream: (async function* () {
      try {
        entered.resolve();
        await release.promise;
        yield Buffer.from("complete");
      } finally {
        closed = true;
      }
    })(),
  };
}

describe.each(modes)("streamed Root.create authority snapshot (native %s)", (mode) => {
  const workspace = () => createRoot(mode);

  for (const privateCreation of [false, true]) {
    const unavailable = privateCreation && process.platform === "darwin" && (mode === "off" || !hasPrivateCreationNative());
    it.skipIf(unavailable).each(["replace", "delete"] as const)(`retains a revoked callback when the caller tries to %s it during a producer pull (private=${privateCreation})`, async (change) => {
      const capability = await workspace();
      const failure = new Error("synthetic expired lease");
      let authorized = true;
      const receivers: unknown[] = [];
      const options: RootCreateStreamOptions = {
        private: privateCreation,
        assertBeforeMutation() { receivers.push(this); if (!authorized) throw failure; },
      };
      const input = pausedInput();
      const pending = capability.create("file", input.stream, options).then(
        () => ({ completed: true }),
        error => ({ completed: false, error }),
      );
      try {
        await Promise.race([
          input.entered,
          pending.then(outcome => {
            throw new Error("Root.create settled before entering the paused producer", { cause: outcome });
          }),
        ]);
        authorized = false;
        if (change === "replace") options.assertBeforeMutation = () => undefined;
        else delete options.assertBeforeMutation;
        input.release();
        const outcome = await pending;
        const names = await fs.readdir(capability.rootReal);
        const published = names.includes("file") ? await fs.readFile(path.join(capability.rootReal, "file"), "utf8") : undefined;
        expect({ outcome, names, published, closed: input.closed }).toEqual({
          outcome: { completed: false, error: failure }, names: [], published: undefined, closed: true,
        });
        expect(receivers.length).toBeGreaterThan(0);
        expect(receivers.every(receiver => receiver === options)).toBe(true);
      } finally {
        input.release();
        await pending;
        await input.stream.return(undefined);
      }
    }, privateCreation && process.platform === "win32" ? 120_000 : undefined);
  }

  it.each([undefined, null, false, 0, "revoked", Object.freeze({ reason: "revoked" })])("preserves the exact authority refusal %j", async (failure) => {
    const capability = await workspace();
    let authorized = true;
    const options = { assertBeforeMutation() { if (!authorized) throw failure; } };
    const input = pausedInput();
    const pending = capability.create("file", input.stream, options).then(
      () => ({ completed: true, error: undefined }),
      error => ({ completed: false, error }),
    );
    await input.entered;
    authorized = false;
    options.assertBeforeMutation = () => undefined;
    input.release();
    const outcome = await pending;
    expect(outcome.completed).toBe(false);
    expect(outcome.error).toBe(failure);
    expect(input.closed).toBe(true);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });

  it.each(["promise", "thenable"] as const)("still rejects a captured callback returning a %s after a producer wait", async (kind) => {
    const capability = await workspace();
    const failure = new Error("asynchronous refusal");
    let asynchronous = false;
    let refusals = 0;
    const options = {
      assertBeforeMutation() {
        if (!asynchronous) return;
        if (kind === "promise") { refusals++; return Promise.reject(failure); }
        return { then(_resolve: unknown, reject: (error: unknown) => void) { refusals++; reject(failure); } };
      },
    };
    const input = pausedInput();
    const pending = capability.create("file", input.stream, options);
    const rejected = expect(pending).rejects.toThrow("assertBeforeMutation must be synchronous");
    await input.entered;
    asynchronous = true;
    options.assertBeforeMutation = () => undefined;
    input.release();
    await rejected;
    expect(refusals).toBe(1);
    expect(input.closed).toBe(true);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });

  it("keeps the original signal and ignores a replacement signal aborted during a producer pull", async () => {
    const capability = await workspace();
    const controller = new AbortController();
    const options = { signal: controller.signal, assertBeforeMutation: () => ({ then: false }) };
    const input = pausedInput();
    const pending = capability.create("file", input.stream, options);
    await input.entered;
    options.signal = AbortSignal.abort(new Error("unrelated replacement signal"));
    input.release();
    await pending;
    expect(input.closed).toBe(true);
    expect(await fs.readFile(path.join(capability.rootReal, "file"), "utf8")).toBe("complete");
    expect(await fs.readdir(capability.rootReal)).toEqual(["file"]);
  });

  it("rejects an already-aborted signal before reading the authority callback", async () => {
    const capability = await workspace();
    const failure = new Error("already aborted");
    const options = {
      signal: AbortSignal.abort(failure),
      get assertBeforeMutation(): () => void { throw new Error("callback must not be read"); },
    };
    const input = pausedInput();
    await expect(capability.create("file", input.stream, options)).rejects.toBe(failure);
    expect(input.closed).toBe(false);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });

  it.each(["replace", "delete", "getter", "inherited", "non-enumerable"] as const)("honors the original signal when options use %s", async (change) => {
    const capability = await workspace();
    const controller = new AbortController();
    const replacement = new AbortController();
    const failure = new Error("original signal aborted");
    const options: RootCreateStreamOptions = change === "inherited"
      ? Object.create({ signal: controller.signal })
      : { signal: controller.signal };
    let reads = 0;
    if (change === "getter") Object.defineProperty(options, "signal", {
      enumerable: true, get: () => reads++ === 0 ? controller.signal : replacement.signal,
    });
    if (change === "non-enumerable") Object.defineProperty(options, "signal", { enumerable: false });
    const input = pausedInput();
    const pending = capability.create("file", input.stream, options);
    const rejected = expect(pending).rejects.toBe(failure);
    await input.entered;
    if (change === "replace") options.signal = replacement.signal;
    if (change === "delete") delete options.signal;
    controller.abort(failure);
    input.release();
    await rejected;
    expect(input.closed).toBe(true);
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });

  it.each(["replace", "delete"] as const)("retains cancellation before publication when the caller tries to %s the signal after producer completion", async (change) => {
    const capability = await workspace();
    const controller = new AbortController();
    const failure = new Error("aborted before publication");
    const options: RootCreateStreamOptions = { signal: controller.signal, durable: "file" };
    let completed = false;
    let stageFd: number | undefined;
    async function* input() { yield Buffer.from("complete"); completed = true; }
    const revoke = (fd: number) => {
      if (stageFd !== undefined || !fsSync.fstatSync(fd).isFile()) return;
      expect(completed).toBe(true);
      expect(fsSync.existsSync(path.join(capability.rootReal, "file"))).toBe(false);
      stageFd = fd;
      if (change === "replace") options.signal = new AbortController().signal;
      else delete options.signal;
      controller.abort(failure);
    };
    routeDarwinFlushToNode();
    const sync = fsSync.fsyncSync;
    vi.spyOn(fsSync, "fsyncSync").mockImplementation(fd => { sync(fd); revoke(fd); });
    const syncDescriptor = fsSync.fsync;
    vi.spyOn(fsSync, "fsync").mockImplementation((fd, callback) => {
      syncDescriptor(fd, error => { revoke(fd); callback(error); });
    });
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => { await sync(); revoke(handle.fd); });
      return handle;
    });
    await expect(capability.create("file", input(), options)).rejects.toBe(failure);
    expect(stageFd).toBeDefined();
    expect(() => fsSync.fstatSync(stageFd!)).toThrow(expect.objectContaining({ code: "EBADF" }));
    expect(await fs.readdir(capability.rootReal)).toEqual([]);
  });
});
