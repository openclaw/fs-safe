import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createFileLockManager } from "../src/file-lock.js";
import {
  DEFAULT_SIDECAR_CHILD_TIMEOUT_MS,
  SIDECAR_PACKAGE_COPY_TIMINGS,
} from "./helpers/sidecar-package-copy-timeouts.js";
import { useTempDirs } from "./helpers/vitest.js";
import { useSuiteFixture } from "./helpers/suite-fixture.js";

const { tempRoot } = useTempDirs();
const exec = promisify(execFile);
const CHILD_DIAGNOSTIC_OUTPUT_LIMIT = 2_000;
const preamble = `
  import assert from "node:assert/strict";
  import fs from "node:fs/promises";
  import path from "node:path";
  import { root } from "@openclaw/fs-safe/root";
  import { acquireFileLock, createFileLockManager } from "@openclaw/fs-safe/file-lock";
  const directory = process.argv[1];
  const targetPath = path.join(directory, "state.json");
  const capability = await root(directory);
  const options = { lockRoot: capability, payload: () => ({ owner: "caller" }) };
`;

interface ChildFailure {
  code?: unknown;
  killed?: unknown;
  signal?: unknown;
  stdout?: unknown;
  stderr?: unknown;
}

function boundedChildOutput(value: unknown): { text: string; omittedChars: number } {
  const text = Buffer.isBuffer(value) ? value.toString("utf8")
    : typeof value === "string" ? value
      : value === undefined || value === null ? "" : String(value);
  if (text.length <= CHILD_DIAGNOSTIC_OUTPUT_LIMIT) return { text, omittedChars: 0 };
  const prefixLength = Math.floor((CHILD_DIAGNOSTIC_OUTPUT_LIMIT - 1) / 2);
  const suffixLength = CHILD_DIAGNOSTIC_OUTPUT_LIMIT - 1 - prefixLength;
  return {
    text: `${text.slice(0, prefixLength)}…${text.slice(-suffixLength)}`,
    omittedChars: text.length - prefixLength - suffixLength,
  };
}

async function runChild(
  directory: string,
  script: string,
  timeoutMs = DEFAULT_SIDECAR_CHILD_TIMEOUT_MS,
): Promise<string> {
  const startedAt = performance.now();
  let stdout: unknown = "";
  let stderr: unknown = "";
  try {
    const result = await exec(
      process.execPath,
      ["--unhandled-rejections=strict", "--input-type=module", "-e", preamble + script, directory],
      { cwd: new URL("..", import.meta.url), timeout: timeoutMs, killSignal: "SIGKILL" },
    );
    stdout = result.stdout;
    stderr = result.stderr;
    expect(stderr).toBe("");
    return result.stdout.trim();
  } catch (cause) {
    const failure = cause !== null && typeof cause === "object" ? cause as ChildFailure : {};
    const details = {
      timeoutBudgetMs: timeoutMs,
      elapsedMs: Math.round(performance.now() - startedAt),
      code: failure.code ?? null,
      killed: failure.killed ?? null,
      signal: failure.signal ?? null,
      stdout: boundedChildOutput(failure.stdout === undefined ? stdout : failure.stdout),
      stderr: boundedChildOutput(failure.stderr === undefined ? stderr : failure.stderr),
    };
    throw new Error(`sidecar child failed: ${JSON.stringify(details)}`, { cause });
  }
}

async function expectAbsent(directory: string, name = "state.json.lock"): Promise<void> {
  await expect(fs.lstat(path.join(directory, name))).rejects.toMatchObject({ code: "ENOENT" });
}

describe("sidecar lock natural process exit", () => {
  it.each(["natural", "explicit"])("preserves an unsettled Root reclaim guard on %s exit", async kind => {
    const directory = await tempRoot("fs-safe-root-guard-exit-");
    const original = JSON.stringify({ owner: "stale" });
    await fs.writeFile(path.join(directory, "state.json.lock"), original);
    const output = await runChild(directory, `
      void acquireFileLock(targetPath, {
        ...options, staleMs: 0, staleRecovery: "remove-if-unchanged",
        shouldReclaim: () => true,
        shouldRemoveStaleLock: async () => {
          console.log("guard-owned");
          if (${JSON.stringify(kind)} === "explicit") process.exit(0);
          return await new Promise(() => {});
        },
      }).catch((error) => { console.error(error); process.exitCode = 1; });
    `);
    expect(output).toBe("guard-owned");
    const guard = path.join(directory, "state.json.lock.reclaim");
    expect((await fs.lstat(guard)).isFile()).toBe(true);
    expect(JSON.parse(await fs.readFile(guard, "utf8"))).toMatchObject({
      pid: expect.any(Number), createdAt: expect.any(String),
    });
    expect(await fs.readFile(path.join(directory, "state.json.lock"), "utf8")).toBe(original);
  });

  it("cleans every manager when an older package copy has no reclaim state", async () => {
    const directory = await tempRoot("fs-safe-lock-exit-legacy-state-");
    await runChild(directory, `
      const legacy = createFileLockManager("legacy-domain");
      const first = await legacy.acquire(path.join(directory, "legacy.json"), {
        ...options, lockRoot: undefined,
      });
      assert.equal(await first.verifyStillHeld(), true);
      const legacyState = globalThis[Symbol.for("fsSafe.sidecarLockManagers")].get("legacy-domain");
      delete legacyState.reclaimGuards;
      delete legacyState.reclaimCleanupRegistered;
      const modern = createFileLockManager("modern-domain");
      const second = await modern.acquire(targetPath, { ...options, lockRoot: undefined });
      assert.equal(await second.verifyStillHeld(), true);
      await modern.acquire(path.join(directory, "retained"), {
        ...options, lockRoot: undefined, retainOnExit: true,
      });
      process.exit(0);
    `);
    await expectAbsent(directory, "legacy.json.lock");
    await expectAbsent(directory);
    const retained = await fs.readFile(path.join(directory, "retained.lock"), "utf8");
    expect(JSON.parse(retained)).toMatchObject({ owner: "caller" });
  });

  it.each(["Root held", "raw held", "Root released"])("cleans %s locks", async (kind) => {
    const directory = await tempRoot("fs-safe-lock-exit-");
    await runChild(directory, `
      const lock = await acquireFileLock(targetPath, {
        ...options, lockRoot: ${kind === "raw held" ? "undefined" : "capability"},
      });
      assert.equal(await lock.verifyStillHeld(), true);
      ${kind === "Root released" ? "await lock.release();" : ""}
    `);
    await expectAbsent(directory);
  });

  it.each(["rewritten", "replacement"])("preserves a %s Root sidecar", async (kind) => {
    const directory = await tempRoot("fs-safe-lock-exit-changed-");
    const replacement = await runChild(directory, `
      const lock = await acquireFileLock(targetPath, options);
      const raw = await fs.readFile(lock.lockPath, "utf8");
      ${kind === "replacement" ? "await fs.unlink(lock.lockPath);" : ""}
      const changed = raw.trimEnd() + "\\n";
      await fs.writeFile(lock.lockPath, changed);
      console.log(JSON.stringify(changed));
    `);
    await expect(fs.readFile(path.join(directory, "state.json.lock"), "utf8"))
      .resolves.toBe(JSON.parse(replacement));
  });

  it.each(["Root", "raw"])("keeps an unchanged %s sidecar acquired with retainOnExit", async (kind) => {
    const directory = await tempRoot("fs-safe-lock-exit-retain-");
    await runChild(directory, `
      const lock = await acquireFileLock(targetPath, {
        ...options, retainOnExit: true,
        lockRoot: ${kind === "raw" ? "undefined" : "capability"},
      });
      assert.equal(await lock.verifyStillHeld(), true);
    `);
    const raw = await fs.readFile(path.join(directory, "state.json.lock"), "utf8");
    expect(JSON.parse(raw)).toEqual({ owner: "caller" });
  });

  it("attempts failed fallback Root cleanup once without an unhandled rejection or shutdown loop", async () => {
    const directory = await tempRoot("fs-safe-lock-exit-failure-");
    const output = await runChild(directory, `
      const { configureFsSafeNative } = await import("@openclaw/fs-safe/config");
      configureFsSafeNative({ mode: "off" });
      const lock = await acquireFileLock(targetPath, options);
      const raw = await fs.readFile(lock.lockPath, "utf8");
      await acquireFileLock(path.join(directory, "healthy.json"), options);
      const remove = capability.remove.bind(capability);
      let removals = 0;
      let cycles = 0;
      capability.remove = async (relativePath, ...args) => {
        if (relativePath !== "state.json.lock") return await remove(relativePath, ...args);
        removals++;
        throw Object.assign(new Error("injected Root.remove failure"), { code: "EIO" });
      };
      process.on("beforeExit", () => { cycles++; });
      process.on("exit", () => console.log(JSON.stringify({ removals, cycles, raw })));
    `);
    const result = JSON.parse(output);
    expect(result).toMatchObject({ removals: 1, cycles: 2 });
    await expect(fs.readFile(path.join(directory, "state.json.lock"), "utf8"))
      .resolves.toBe(result.raw);
    await expectAbsent(directory, "healthy.json.lock");
  });

  it("force-releases a reentrant holder and clears its compromise timer", async () => {
    const directory = await tempRoot("fs-safe-lock-exit-reentrant-");
    const output = await runChild(directory, `
      const manager = createFileLockManager("reentrant");
      const nestedOptions = {
        ...options, reentrantOwner: "owner", compromiseCheckIntervalMs: 1_000,
        onCompromised: () => { throw new Error("unexpected compromise"); },
      };
      await manager.acquire(targetPath, nestedOptions);
      await manager.acquire(targetPath, nestedOptions);
      const held = [...globalThis[Symbol.for("fsSafe.sidecarLockManagers")]
        .get("reentrant").held.values()][0];
      assert.equal(held.refCount, 2);
      assert.ok(held.compromiseTimer);
      let closes = 0;
      const close = held.handle.close.bind(held.handle);
      held.handle.close = async () => { closes++; await close(); };
      process.on("exit", () => console.log(JSON.stringify({
        closes, timerCleared: held.compromiseTimer === undefined,
      })));
    `);
    expect(JSON.parse(output)).toEqual({ closes: 1, timerCleared: true });
    await expectAbsent(directory);
  });

  it("manager reset still releases a retainOnExit raw lock", async () => {
    const directory = await tempRoot("fs-safe-lock-reset-retain-");
    const target = path.join(directory, "state.json");
    const manager = createFileLockManager("reset-retain");
    const lock = await manager.acquire(target, { payload: () => ({ owner: "caller" }), retainOnExit: true });
    expect(await lock.verifyStillHeld()).toBe(true);
    manager.reset();
    await expectAbsent(directory);
  });

  it("upgrades an in-process reentrant hold to retainOnExit", async () => {
    const directory = await tempRoot("fs-safe-lock-reentrant-retain-");
    const target = path.join(directory, "state.json");
    const manager = createFileLockManager("reentrant-retain");
    const options = {
      payload: () => ({ owner: "caller" }),
      reentrantOwner: "owner",
    };
    await manager.acquire(target, options);
    await manager.acquire(target, { ...options, retainOnExit: true });
    const held = [...globalThis[Symbol.for("fsSafe.sidecarLockManagers")].get("reentrant-retain").held.values()][0];
    expect(held.refCount).toBe(2);
    expect(held.retainOnExit).toBe(true);
    await manager.reset();
  });

  it("keeps the sidecar when a reentrant retainOnExit upgrades a default hold before exit", async () => {
    const directory = await tempRoot("fs-safe-lock-exit-upgrade-");
    await runChild(directory, `
      const manager = createFileLockManager("exit-upgrade");
      const nested = { ...options, reentrantOwner: "owner" };
      await manager.acquire(targetPath, nested);
      await manager.acquire(targetPath, { ...nested, retainOnExit: true });
    `);
    const raw = await fs.readFile(path.join(directory, "state.json.lock"), "utf8");
    expect(JSON.parse(raw)).toEqual({ owner: "caller" });
  });

  it("rejects retainOnExit when a legacy package copy owns the exit handlers", async () => {
    const globalWithCleanup = globalThis as Record<symbol, unknown>;
    const cleanupKey = Symbol.for("fsSafe.sidecarLockCleanupRegistered");
    const retainAwareKey = Symbol.for("fsSafe.sidecarLockRetainAwareCleanup");
    const priorCleanup = globalWithCleanup[cleanupKey];
    const priorRetainAware = globalWithCleanup[retainAwareKey];
    // Simulate a legacy copy that registered the exit handler without the
    // retain-aware marker; the new copy must fail closed, not silently lose it.
    globalWithCleanup[cleanupKey] = true;
    delete globalWithCleanup[retainAwareKey];
    try {
      const directory = await tempRoot("fs-safe-lock-legacy-retain-");
      const manager = createFileLockManager("legacy-retain");
      await expect(
        manager.acquire(path.join(directory, "state.json"), {
          payload: () => ({ owner: "caller" }),
          retainOnExit: true,
        }),
      ).rejects.toMatchObject({ code: "helper-unavailable" });
    } finally {
      if (priorCleanup === undefined) delete globalWithCleanup[cleanupKey];
      else globalWithCleanup[cleanupKey] = priorCleanup;
      if (priorRetainAware === undefined) delete globalWithCleanup[retainAwareKey];
      else globalWithCleanup[retainAwareKey] = priorRetainAware;
    }
  });

  it("joins a fallback explicit release already in flight", async () => {
    const directory = await tempRoot("fs-safe-lock-exit-in-flight-");
    const output = await runChild(directory, `
      const { configureFsSafeNative } = await import("@openclaw/fs-safe/config");
      configureFsSafeNative({ mode: "off" });
      const lock = await acquireFileLock(targetPath, options);
      const remove = capability.remove.bind(capability);
      let removals = 0;
      let finish;
      capability.remove = async (...args) => {
        removals++;
        await new Promise(resolve => { finish = resolve; });
        return await remove(...args);
      };
      let released = false;
      void lock.release().then(() => { released = true; });
      process.once("beforeExit", () => {
        assert.equal(removals, 1);
        setImmediate(finish);
      });
      process.on("exit", () => console.log(JSON.stringify({ removals, released })));
    `);
    expect(JSON.parse(output)).toEqual({ removals: 1, released: true });
    await expectAbsent(directory);
  });

  describe("physical package copies", () => {
    let directory: string | undefined;
    const run = useSuiteFixture(async () => {
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "fs-safe-lock-exit-copies-"));
      const copy = path.join(directory, "copy");
      await fs.mkdir(copy);
      await fs.copyFile(new URL("../package.json", import.meta.url), path.join(copy, "package.json"));
      await fs.cp(new URL("../dist", import.meta.url), path.join(copy, "dist"), { recursive: true });
      return directory;
    }, async () => {
      if (directory) await fs.rm(directory, { recursive: true, force: true });
    }, SIDECAR_PACKAGE_COPY_TIMINGS.hookTimeoutMs);

    it("deduplicates listeners across manager domains and physical package copies", () => run(async (directory) => {
      const output = await runChild(directory, `
        const { createRequire } = await import("node:module");
        const { pathToFileURL } = await import("node:url");
        const copyRequire = createRequire(path.join(directory, "copy", "package.json"));
        const other = await import(pathToFileURL(copyRequire.resolve("@openclaw/fs-safe/file-lock")));
        assert.notEqual(other.createFileLockManager, createFileLockManager);
        const before = process.listenerCount("beforeExit");
        for (let index = 0; index < 12; index++) {
          const api = index % 2 ? other : { createFileLockManager };
          await api.createFileLockManager("domain-" + index)
            .acquire(path.join(directory, index + ".json"), options);
        }
        console.log(process.listenerCount("beforeExit") - before);
      `, SIDECAR_PACKAGE_COPY_TIMINGS.childTimeoutMs);
      expect(output).toBe("1");
      for (let index = 0; index < 12; index++) await expectAbsent(directory, `${index}.json.lock`);
    }), SIDECAR_PACKAGE_COPY_TIMINGS.testTimeoutMs);
  });

  it("registers beforeExit when an older copy already registered exit cleanup", async () => {
    const directory = await tempRoot("fs-safe-lock-exit-legacy-");
    const output = await runChild(directory, `
      const oldExit = () => {};
      globalThis[Symbol.for("fsSafe.sidecarLockCleanupRegistered")] = true;
      globalThis[Symbol.for("fsSafe.sidecarLockCleanupHandler")] = oldExit;
      process.on("exit", oldExit);
      const before = process.listenerCount("beforeExit");
      const exits = process.listenerCount("exit");
      await acquireFileLock(targetPath, options);
      assert.equal(process.listenerCount("exit"), exits);
      assert.equal(globalThis[Symbol.for("fsSafe.sidecarLockCleanupHandler")], oldExit);
      console.log(process.listenerCount("beforeExit") - before);
    `);
    expect(output).toBe("1");
    await expectAbsent(directory);
  });

  it("re-arms after a completed cleanup cycle when another listener acquires", async () => {
    const directory = await tempRoot("fs-safe-lock-exit-rearm-");
    const output = await runChild(directory, `
      const manager = createFileLockManager("rearm");
      await manager.acquire(targetPath, options);
      let cycles = 0;
      let acquired = false;
      let checkCleanup = false;
      let settled = false;
      process.on("beforeExit", () => {
        cycles++;
        // Retained Windows cleanup can finish without scheduling I/O. Give
        // either backend a checkpoint, then observe cleanup before reacquiring.
        if (!checkCleanup) {
          checkCleanup = true;
          setImmediate(() => {});
          return;
        }
        assert.equal(manager.heldEntries().length, 0);
        if (acquired) { settled = true; return; }
        checkCleanup = false;
        setImmediate(() => {
          void manager.acquire(targetPath, options).then(() => { acquired = true; });
        });
      });
      process.on("exit", () => console.log(JSON.stringify({ cycles, acquired, settled })));
    `);
    expect(JSON.parse(output)).toMatchObject({ acquired: true, settled: true });
    await expectAbsent(directory);
  });
});
