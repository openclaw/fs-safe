import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetFsSafeNativeConfigForTest,
  configureFsSafeNative,
} from "../src/native-config.js";
import {
  createTrapCounter,
  expectSecureReadRefusal,
  inspectThroughBothPublicRoutes,
} from "./helpers/windows-owner-diagnostics.js";
import { itPosix, useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

const trapCounter = () => createTrapCounter("hostile stderr hook executed");

function proxyTraps(trap: () => never) {
  return { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, has: trap, ownKeys: trap };
}

function poisonedBuffer(text: string, trap: () => never) {
  const bytes = Buffer.from(text);
  for (const name of ["length", "utf8Slice", "buffer", "byteOffset", "byteLength"]) {
    Object.defineProperty(bytes, name, { configurable: true, get: trap });
  }
  return bytes;
}

async function targetFixture(prefix: string): Promise<string> {
  const root = await tempRoot(prefix);
  const target = path.join(root, "secret.json");
  await fs.writeFile(target, "PRIVATE_FILE_CONTENT", { mode: 0o600 });
  return target;
}

async function inspectStderrThroughBothRoutes(target: string, stderr: unknown) {
  const cause = Object.assign(new Error("command failed"), {
    code: 5,
    killed: false,
    signal: null,
    stderr,
    stdout: "PRIVATE_STDOUT",
  });
  return { ...await inspectThroughBothPublicRoutes(target, cause), cause };
}

function expectStderrResult(
  result: Awaited<ReturnType<typeof inspectStderrThroughBothRoutes>>,
  expected: string,
): void {
  const errorDetail = { exitCode: 5, timedOut: false, signal: null, stderr: expected };
  expect(result.advanced).toMatchObject({ ok: false, error: "Error: command failed", errorDetail });
  expect(result.pathname).toMatchObject({
    ok: true, source: "unknown", ownerError: "Error: command failed", errorDetail,
  });
  expect(result.advanced.errorCause).toBe(result.cause);
  expect(result.pathname.errorCause).toBe(result.cause);
  expect(result.exec).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(result.advanced.errorDetail)).not.toContain("PRIVATE_STDOUT");
}

beforeEach(() => configureFsSafeNative({ mode: "off" }));
afterEach(() => {
  vi.restoreAllMocks();
  __resetFsSafeNativeConfigForTest();
});

describe("Windows owner stderr intrinsic snapshots", () => {
  it.each([
    {
      name: "ordinary proxy prototype",
      create: () => {
        const counter = trapCounter();
        const prototype = new Proxy({}, proxyTraps(counter.trap));
        return {
          value: Object.create(prototype),
          untouched: () => expect(counter.count()).toBe(0),
        };
      },
    },
    {
      name: "revoked proxy prototype",
      create: () => {
        const revocable = Proxy.revocable({}, {});
        revocable.revoke();
        return { value: Object.create(revocable.proxy), untouched: () => {} };
      },
    },
  ])("ignores a non-byte stderr object with $name", async ({ create }) => {
    const target = await targetFixture("fs-safe-owner-stderr-object-");
    const { value, untouched } = create();
    const result = await inspectStderrThroughBothRoutes(target, value);

    expectStderrResult(result, "");
    untouched();
  });

  it("reads real Buffer bytes without touching hostile own compatibility hooks", async () => {
    const target = await targetFixture("fs-safe-owner-stderr-own-");
    const counter = trapCounter();
    const stderr = poisonedBuffer("original bytes\n", counter.trap);

    const result = await inspectStderrThroughBothRoutes(target, stderr);

    expectStderrResult(result, "original bytes\\u000a");
    expect(counter.count()).toBe(0);
  });

  it.each([
    {
      name: "null prototype",
      alter: (value: Buffer, _trap: () => never) => Object.setPrototypeOf(value, null),
    },
    {
      name: "ordinary proxy prototype",
      alter: (value: Buffer, trap: () => never) => {
        const handler: ProxyHandler<object> = {};
        const prototype = new Proxy({}, handler);
        Object.setPrototypeOf(value, prototype);
        Object.assign(handler, proxyTraps(trap));
      },
    },
    {
      name: "revoked proxy prototype",
      alter: (value: Buffer, _trap: () => never) => {
        const revocable = Proxy.revocable({}, {});
        Object.setPrototypeOf(value, revocable.proxy);
        revocable.revoke();
      },
    },
  ])("reads real Buffer bytes with a $name", async ({ alter }) => {
    const target = await targetFixture("fs-safe-owner-stderr-prototype-");
    const counter = trapCounter();
    const stderr = Buffer.from("prototype safe\n");
    Object.defineProperties(stderr, {
      [Symbol.iterator]: { configurable: true, get: counter.trap },
      constructor: { configurable: true, get: counter.trap },
    });
    alter(stderr, counter.trap);

    const result = await inspectStderrThroughBothRoutes(target, stderr);

    expectStderrResult(result, "prototype safe\\u000a");
    expect(counter.count()).toBe(0);
  });

  it("returns an empty bounded detail for a detached Uint8Array", async () => {
    const target = await targetFixture("fs-safe-owner-stderr-detached-");
    const stderr = new Uint8Array([100, 101, 116, 97, 99, 104, 101, 100]);
    const backing = stderr.buffer as ArrayBuffer;
    structuredClone(backing, { transfer: [backing] });

    const result = await inspectStderrThroughBothRoutes(target, stderr);

    expectStderrResult(result, "");
  });

  it.each([
    ["ordinary Buffer", () => Buffer.from("buffer denied\n"), "buffer denied\\u000a"],
    ["nonzero-offset Buffer", () => Buffer.from("__offset denied\n__").subarray(2, -2), "offset denied\\u000a"],
    ["genuine Uint8Array", () => new Uint8Array(Buffer.from("uint8 denied\n")), "uint8 denied\\u000a"],
    ["UTF-8 BOM", () => Buffer.from([0xef, 0xbb, 0xbf, 0x62, 0x6f, 0x6d]), "\ufeffbom"],
    ["malformed UTF-8", () => Buffer.from([0xc3, 0x28]), "�("],
    ["control bytes", () => Buffer.from([0x00, 0x0a, 0x1b, 0x7f, 0xc2, 0x80]), "\\u0000\\u000a\\u001b\\u007f\\u0080"],
    ["empty Buffer", () => Buffer.alloc(0), ""],
    ["oversized Buffer", () => Buffer.alloc(1601, 0x61), `${"a".repeat(399)}…`],
  ] as const)("decodes and bounds %s with exact diagnostics", async (_name, create, expected) => {
    const target = await targetFixture("fs-safe-owner-stderr-bytes-");

    const result = await inspectStderrThroughBothRoutes(target, create());

    expectStderrResult(result, expected);
    expect(expected.length).toBeLessThanOrEqual(400);
  });

  itPosix("keeps a poisoned Buffer cause exact while secure read closes before content access", async () => {
    const target = await targetFixture("fs-safe-owner-stderr-secure-");
    const counter = trapCounter();
    const stderr = poisonedBuffer("secure read denied\n", counter.trap);
    const cause = Object.assign(new Error("command failed"), {
      code: 5,
      killed: false,
      signal: null,
      stderr,
    });
    const failure = await expectSecureReadRefusal(target, cause, "PRIVATE_FILE_CONTENT");
    expect(failure.details?.stderr).toBe("secure read denied\\u000a");
    expect(counter.count()).toBe(0);
  });
});
