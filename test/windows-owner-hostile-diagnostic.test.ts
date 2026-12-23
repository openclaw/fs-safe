import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PermissionCommandError,
  formatCaughtPermissionFailure,
} from "../src/permission-exec.js";
import {
  __resetFsSafeNativeConfigForTest,
  configureFsSafeNative,
} from "../src/native-config.js";
import { inspectWindowsAcl } from "../src/permissions-windows.js";
import {
  createTrapCounter,
  expectSecureReadRefusal,
  inspectThroughBothPublicRoutes,
} from "./helpers/windows-owner-diagnostics.js";
import { itPosix, useRealTempDirs } from "./helpers/vitest.js";

const ENV = { SystemRoot: "C:\\Windows" };
const { tempRoot } = useRealTempDirs();

const trapCounter = () => createTrapCounter("hostile diagnostic hook executed");

function hostileProxy(error: Error, trap: () => never) {
  return new Proxy(error, { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, has: trap, ownKeys: trap });
}

const HOSTILE_FAILURES: { name: string; create(trap: () => never): unknown }[] = [
  {
    name: "coercion hooks",
    create: trap => Object.create(null, {
      [Symbol.toPrimitive]: { value: trap }, toString: { value: trap }, valueOf: { value: trap },
    }),
  },
  {
    name: "throwing name and message accessors",
    create: trap => Object.create(Error.prototype, { name: { get: trap }, message: { get: trap } }),
  },
  {
    name: "object-valued message",
    create: trap => Object.create(null, {
      message: { value: Object.create(null, { [Symbol.toPrimitive]: { value: trap } }) },
    }),
  },
  { name: "null-prototype object", create: () => Object.create(null) },
  { name: "function", create: () => function customDiagnosticFailure() {} },
  {
    name: "ordinary proxy",
    create: trap => hostileProxy(Object.assign(new Error("hidden"), { code: 5, stderr: "hidden stderr" }), trap),
  },
  {
    name: "revoked proxy",
    create() {
      const revocable = Proxy.revocable(new Error("hidden"), {});
      revocable.revoke();
      return revocable.proxy;
    },
  },
];

function rejectedQuery(error: unknown) {
  return inspectWindowsAcl("C:\\fixture", { env: ENV, exec: async () => { throw error; } });
}

afterEach(() => {
  vi.restoreAllMocks();
  __resetFsSafeNativeConfigForTest();
});

function expectBoundedFailure(result: {
  error?: string;
  errorCause?: unknown;
}, value: unknown): void {
  expect(Object.hasOwn(result, "errorCause")).toBe(true);
  expect(result.errorCause).toBe(value);
  expect(typeof result.error).toBe("string");
  if (value === "") {
    expect(result.error).toBe("");
  } else {
    expect(result.error!.length).toBeGreaterThan(0);
  }
  expect(result.error!.length).toBeLessThanOrEqual(400);
  expect(result.error).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u);
}

async function checkPublicFailures(value: unknown) {
  configureFsSafeNative({ mode: "off" });
  const target = path.join(await tempRoot("fs-safe-owner-failure-"), "secret.json");
  await fs.writeFile(target, "secret", { mode: 0o600 });
  const { advanced, pathname, exec } = await inspectThroughBothPublicRoutes(target, value);
  expect(advanced).toMatchObject({ ok: false, entries: [] });
  expect(pathname).toMatchObject({ ok: true, source: "unknown" });
  expectBoundedFailure(advanced, value);
  expect(Object.hasOwn(pathname, "errorCause")).toBe(true);
  expectBoundedFailure({ error: pathname.ownerError, errorCause: pathname.errorCause }, value);
  expect(exec).toHaveBeenCalledTimes(2);
  return { advanced, pathname };
}

describe("Windows owner caught-failure diagnostics", () => {
  it.each(HOSTILE_FAILURES)("fails closed without invoking $name", async ({ create }) => {
    const counter = trapCounter();
    const { advanced, pathname } = await checkPublicFailures(create(counter.trap));
    expect(advanced.errorDetail).toBeUndefined();
    expect(pathname.errorDetail).toBeUndefined();
    expect(counter.count()).toBe(0);
  });

  it.each([
    undefined, null, false, true, 0, -0, Number.NaN, Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY, 12n, "", "plain rejection", Symbol("symbolic rejection"),
  ])("formats primitive rejection %s without escaping the public inspector", async (value) => {
    await checkPublicFailures(value);
  });

  it("formats primitives without calling their mutable prototype methods", () => {
    const values = [null, undefined, false, true, -0, Number.NaN, Infinity, -Infinity, 12n, Symbol("value")];
    const unexpected = () => { throw new Error("primitive prototype conversion was invoked"); };
    let actual: string[];
    try {
      vi.spyOn(Number.prototype, "toString").mockImplementation(unexpected);
      vi.spyOn(BigInt.prototype, "toString").mockImplementation(unexpected);
      vi.spyOn(Symbol.prototype, "toString").mockImplementation(unexpected);
      actual = values.map(formatCaughtPermissionFailure);
    } finally {
      vi.restoreAllMocks();
    }
    expect(actual).toEqual(["null", "undefined", "false", "true", "0", "NaN", "Infinity", "-Infinity", "12", "Symbol(value)"]);
  });

  it.each([
    { error: new Error("ordinary failure"), display: "Error: ordinary failure" },
    { error: new SyntaxError("invalid descriptor"), display: "SyntaxError: invalid descriptor" },
  ])("retains ordinary $display diagnostics", async ({ error, display }) => {
    const result = await rejectedQuery(error);

    expect(result.error).toBe(display);
    expect(result.errorCause).toBe(error);
    expect(result.errorDetail).toBeUndefined();
  });

  it("escapes and bounds ordinary error display text", async () => {
    const error = new Error(`denied\n\u001b[31m${"x".repeat(500)}`);
    const result = await rejectedQuery(error);

    expect(result.error).toHaveLength(400);
    expect(result.error).toMatch(/^Error: denied\\u000a\\u001b\[31m/u);
    expect(result.error).toMatch(/…$/u);
    expect(result.error).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
  });

  it.each([
    { stderr: "access denied\n", expected: "access denied\\u000a" },
    { stderr: Buffer.from("buffer denied\n"), expected: "buffer denied\\u000a" },
  ])("retains raw command diagnostics for $expected", async ({ stderr, expected }) => {
    const error = Object.assign(new Error("command failed"), {
      code: 5,
      signal: null,
      killed: false,
      stderr,
      stdout: "PRIVATE_STDOUT",
    });
    const result = await rejectedQuery(error);

    expect(result).toMatchObject({
      ok: false,
      error: "Error: command failed",
      errorDetail: {
        command: expect.stringContaining("windows-security-helper.exe"),
        durationMs: expect.any(Number),
        timedOut: false,
        exitCode: 5,
        signal: null,
        stderr: expected,
      },
    });
    expect(JSON.stringify(result.errorDetail)).not.toContain("PRIVATE_STDOUT");
    expect(result.errorCause).toBe(error);
  });

  it("retains wrapped timeout diagnostics without using instanceof", async () => {
    const cause = Object.assign(new Error("timed out"), {
      code: null,
      killed: true,
      signal: "SIGKILL",
      stderr: "deadline\n",
    });
    let wrapped: PermissionCommandError | undefined;
    const result = await inspectWindowsAcl("C:\\fixture", {
      env: ENV,
      exec: async (command) => {
        wrapped = new PermissionCommandError(command, 30_125, cause);
        throw wrapped;
      },
    });

    expect(result.errorCause).toBe(wrapped);
    expect(result).toMatchObject({
      error: "PermissionCommandError: Windows permission inspection timed out after 30000ms",
      errorDetail: {
        command: expect.stringContaining("windows-security-helper.exe"),
        durationMs: 30_125,
        timedOut: true,
        exitCode: null,
        signal: "SIGKILL",
        stderr: "deadline\\u000a",
      },
    });
  });

  it("extracts independent data metadata without invoking accessors", async () => {
    const counter = trapCounter();
    const error = Object.create(null);
    Object.defineProperties(error, {
      message: { get: counter.trap },
      code: { get: counter.trap },
      killed: { get: counter.trap },
      signal: { value: "SIGTERM" },
      stderr: { value: "partial diagnostics\n" },
      stdout: { get: counter.trap },
    });

    const result = await rejectedQuery(error);

    expect(counter.count()).toBe(0);
    expect(result.error).toBe("Unknown object failure");
    expect(result.errorDetail).toMatchObject({
      timedOut: false,
      exitCode: null,
      signal: "SIGTERM",
      stderr: "partial diagnostics\\u000a",
    });
    expect(result.errorCause).toBe(error);
  });

  it.each(["code", "signal", "killed", "stderr"])("retains a present but undefined %s diagnostic field", async field => {
    for (const inherited of [false, true]) {
      const properties = Object.create(null);
      Object.defineProperty(properties, field, { value: undefined });
      const error = inherited ? Object.create(properties) : properties;
      const result = await rejectedQuery(error);
      expect(result.errorCause).toBe(error);
      expect(result.errorDetail).toMatchObject({
        command: expect.stringContaining("windows-security-helper.exe"),
        timedOut: false, exitCode: null, signal: null, stderr: "",
      });
    }
  });

  it("omits structured fields hidden behind accessors", async () => {
    const counter = trapCounter();
    const wrapped = new PermissionCommandError("powershell.exe", 4, new Error("failure"));
    for (const field of ["command", "durationMs", "timedOut", "exitCode", "signal", "stderr"]) {
      Object.defineProperty(wrapped, field, { configurable: true, get: counter.trap });
    }

    const result = await rejectedQuery(wrapped);

    expect(counter.count()).toBe(0);
    expect(result.error).toBe(
      "PermissionCommandError: Windows permission command powershell.exe failed (exit code null, signal none)",
    );
    expect(result.errorDetail).toBeUndefined();
    expect(result.errorCause).toBe(wrapped);
  });

  itPosix("fails a simulated secure read before content access and closes its descriptor", async () => {
    configureFsSafeNative({ mode: "off" });
    const root = await tempRoot("fs-safe-owner-secure-read-");
    const target = path.join(root, "secret.json");
    const secret = "PRIVATE_FILE_CONTENT";
    await fs.writeFile(target, secret, { mode: 0o600 });
    const traps = trapCounter();
    const cause = hostileProxy(new Error("hidden"), traps.trap);
    await expectSecureReadRefusal(target, cause, secret);
    expect(traps.count()).toBe(0);
  });
});
