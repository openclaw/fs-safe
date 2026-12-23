import fs from "node:fs";
import { afterEach, describe, expect, vi } from "vitest";
import { type SecureTempRootDescriptorAdapter } from "../src/secure-temp-dir.js";
import { itPosix } from "./helpers/vitest.js";
import { exactTempStat, secureTempAdapterFixture as createFixture, tempError } from "./helpers/secure-temp-adapter.js";

afterEach(() => vi.restoreAllMocks());

describe("secure-temp descriptor authority", () => {
  itPosix("keeps the secure existing fast path to one lstat and access without opening", () => {
    const f = createFixture();
    f.state.named.mode = 0o40750n;
    expect(f.resolve()).toBe(f.candidate);
    expect(f.lstatSync).toHaveBeenCalledExactlyOnceWith(f.candidate, { bigint: true });
    expect(f.accessSync).toHaveBeenCalledTimes(1);
    for (const op of [f.openSync, f.fchmodSync, f.closeSync]) expect(op).not.toHaveBeenCalled();
    expect(f.legacyLstat).not.toHaveBeenCalled();
    expect(f.chmodSync).not.toHaveBeenCalled();
  });

  itPosix.each([0o40700n, 0o40500n])("admits or finalizes a newly created directory at %s", (createdMode) => {
    const f = createFixture();
    f.state.exists = false;
    f.state.createdMode = createdMode;
    expect(f.resolve()).toBe(f.candidate);
    expect(f.mkdirSync).toHaveBeenCalledExactlyOnceWith(f.candidate, { recursive: true, mode: 0o700 });
    expect(f.fchmodSync).toHaveBeenCalledTimes(createdMode === 0o40700n ? 0 : 1);
    expect(f.openSync).toHaveBeenCalledTimes(1);
    expect(f.closeSync).toHaveBeenCalledTimes(1);
    expect(f.state.named.mode).toBe(0o40700n);
    expect(f.chmodSync).not.toHaveBeenCalled();
  });

  itPosix("repairs broad modes only through a pinned no-follow descriptor", () => {
    const f = createFixture();
    expect(f.resolve()).toBe(f.candidate);
    expect(f.openSync).toHaveBeenCalledExactlyOnceWith(f.candidate, 0x30800);
    expect(f.fchmodSync).toHaveBeenCalledExactlyOnceWith(42, 0o700);
    expect(f.fstatSync.mock.calls.every((args) => args[0] === 42 && args[1]?.bigint === true)).toBe(true);
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
    expect(f.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("tightened permissions"));
    expect(f.chmodSync).not.toHaveBeenCalled();
  });

  const identities = [
    -(1n << 63n), -(1n << 63n) + 1n, -1n,
    1n << 63n, (1n << 64n) - 1n, 1n << 64n, 1n << 80n,
  ].flatMap((value) => [
    { dev: value, ino: 17n }, { dev: 3n, ino: value }, { dev: value, ino: value },
  ]);
  identities.push({ dev: 0n, ino: 17n });
  itPosix.each(identities.flatMap((identity) =>
    ["existing", "repair", "created"].map((phase) => ({ ...identity, phase })),
  ))("preserves exact dev=$dev ino=$ino through $phase admission", ({ dev, ino, phase }) => {
    const f = createFixture();
    Object.assign(f.state.named, { dev, ino, mode: phase === "existing" ? 0o40750n : 0o40777n });
    if (phase === "created") {
      f.state.exists = false;
      f.mkdirSync.mockImplementation(() => {
        f.state.exists = true;
        f.state.named = { ...exactTempStat(ino, 0o40500n), dev };
      });
    }
    expect(f.resolve()).toBe(f.candidate);
    expect(f.state.named).toMatchObject({ dev, ino, mode: phase === "existing" ? 0o40750n : 0o40700n });
    expect(f.openSync).toHaveBeenCalledTimes(phase === "existing" ? 0 : 1);
    expect(f.fchmodSync).toHaveBeenCalledTimes(phase === "existing" ? 0 : 1);
    expect(f.closeSync).toHaveBeenCalledTimes(phase === "existing" ? 0 : 1);
    expect(f.chmodSync).not.toHaveBeenCalled();
  });

  const malformed = [
    { dev: 3 }, { dev: undefined }, { dev: -(1n << 63n) - 1n }, { ino: 0n }, { ino: -(1n << 63n) - 1n },
    { ino: 9007199254740992 }, { ino: undefined }, { uid: 501 }, { uid: undefined },
    { uid: -1n }, { uid: 502n }, { mode: 0o40777 }, { mode: undefined }, { mode: -1n },
    { mode: 0x1_0000_0000n }, { mode: 0o100777n },
    { isDirectory: () => false }, { isSymbolicLink: () => true },
  ];
  const malformedCases = malformed.flatMap((patch, index) =>
    [false, true].map(signed => ({ patch, index, signed })));
  itPosix.each(malformedCases)("rejects malformed admission facts $index (signed=$signed) before open", ({ patch, signed }) => {
    const f = createFixture();
    f.lstatSync.mockReturnValue({ ...exactTempStat(), ...(signed ? { dev: -1n, ino: -1n } : {}), ...patch } as never);
    expect(f.resolve).toThrow("Unsafe fallback");
    for (const op of [f.openSync, f.fchmodSync, f.closeSync]) expect(op).not.toHaveBeenCalled();
  });

  itPosix.each(malformedCases)("rejects malformed descriptor facts $index (signed=$signed) and closes once", ({ patch, signed }) => {
    const f = createFixture();
    if (signed) Object.assign(f.state.named, { dev: -1n, ino: -1n });
    f.fstatSync.mockReturnValue({ ...f.state.named, ...patch } as never);
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.fchmodSync).not.toHaveBeenCalled();
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects an invalid process UID %s", (uid) => {
    const f = createFixture();
    f.options.getuid = () => uid;
    expect(f.resolve).toThrow("user identity is invalid");
    expect(f.lstatSync).not.toHaveBeenCalled();
    expect(f.fchmodSync).not.toHaveBeenCalled();
  });

  itPosix("cannot repair when the UID is unavailable and access fails", () => {
    const f = createFixture();
    f.options.getuid = () => undefined;
    f.accessSync.mockImplementation(() => { throw tempError("EACCES"); });
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.openSync).not.toHaveBeenCalled();
    expect(f.fchmodSync).not.toHaveBeenCalled();
  });

  itPosix.each(["lstatSync", "fstatSync", "openSync", "fchmodSync", "closeSync", "constants"] as const)("makes repair unavailable with a partial descriptor bundle missing %s", (field) => {
    const f = createFixture();
    delete (f.descriptor as Partial<SecureTempRootDescriptorAdapter>)[field];
    expectNoHostRepair(f);
    expect(f.openSync).not.toHaveBeenCalled();
  });

  itPosix.each(["O_RDONLY", "O_DIRECTORY", "O_NOFOLLOW", "O_NONBLOCK"] as const)("rejects unavailable %s flags without opening", (flag) => {
    const f = createFixture();
    f.descriptor.constants[flag] = undefined as never;
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.openSync).not.toHaveBeenCalled();
    expect(f.fchmodSync).not.toHaveBeenCalled();
  });

  itPosix.each([null, false, 7])("does not substitute host descriptor authority for an invalid bundle %s", (descriptor) => {
    const f = createFixture();
    f.options.descriptor = descriptor as never;
    expectNoHostRepair(f);
  });

  itPosix.each(["EACCES", "ELOOP", "ENOTDIR"])("does not reopen or chmod by path after open rejects with %s", (code) => {
    const f = createFixture();
    f.openSync.mockImplementation(() => { throw tempError(code); });
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.openSync).toHaveBeenCalledTimes(1);
    expect(f.fchmodSync).not.toHaveBeenCalled();
    expect(f.chmodSync).not.toHaveBeenCalled();
    expect(f.closeSync).not.toHaveBeenCalled();
  });

  itPosix("captures options, adapter functions and flags before any callback", () => {
    const f = createFixture();
    const changed = vi.fn(() => { throw new Error("changed adapter used"); });
    f.options.getuid = () => {
      f.options.tmpdir = changed;
      f.options.accessSync = changed;
      f.options.warn = changed;
      f.options.preferredDir = "changed-path";
      f.descriptor.openSync = changed;
      f.descriptor.fchmodSync = changed;
      f.descriptor.closeSync = changed;
      f.descriptor.constants.O_NOFOLLOW = 0;
      return 501;
    };
    expect(f.resolve()).toBe(f.candidate);
    expect(f.fchmodSync).toHaveBeenCalledExactlyOnceWith(42, 0o700);
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
    expect(changed).not.toHaveBeenCalled();
  });
});

function expectNoHostRepair(f: ReturnType<typeof createFixture>) {
  const open = vi.spyOn(fs, "openSync");
  const chmod = vi.spyOn(fs, "fchmodSync");
  expect(f.resolve).toThrow("Unsafe fallback");
  for (const operation of [open, chmod, f.chmodSync]) expect(operation).not.toHaveBeenCalled();
}

function resolveFailure(f: ReturnType<typeof createFixture>) {
  try { f.resolve(); } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("expected secure temp admission to fail");
}

describe.each([
  { label: "positive", dev: 3n, ino: 17n },
  { label: "signed device", dev: -(1n << 63n), ino: 17n },
  { label: "signed inode", dev: 3n, ino: -(1n << 63n) },
])("secure-temp repair races and failures ($label)", (identity) => {
  const fixture = () => {
    const fixture = createFixture();
    Object.assign(fixture.state.named, { dev: identity.dev, ino: identity.ino });
    return fixture;
  };
  itPosix("rejects a safe replacement between initial admission and descriptor open", () => {
    const f = fixture();
    f.lstatSync.mockImplementationOnce(() => {
      const admitted = { ...f.state.named };
      f.state.named = exactTempStat(18n, 0o40700n);
      return admitted;
    });
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.openSync).not.toHaveBeenCalled();
    expect(f.fchmodSync).not.toHaveBeenCalled();
  });

  itPosix("rejects a replacement opened instead of the admitted object", () => {
    const f = fixture();
    f.openSync.mockImplementation(() => {
      f.state.named = exactTempStat(18n);
      f.state.pinned = f.state.named;
      return 42;
    });
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.fchmodSync).not.toHaveBeenCalled();
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix("rejects a bigint identity mismatch even when numeric identities collide", () => {
    const f = fixture();
    f.state.named.ino = 9007199254740992n;
    f.fstatSync.mockImplementation(() => ({ ...f.state.pinned, ino: 9007199254740993n }));
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.fchmodSync).not.toHaveBeenCalled();
    expect(f.closeSync).toHaveBeenCalledTimes(1);
  });

  itPosix.each([
    [-(1n << 63n), -(1n << 63n) + 1n],
    [-1n, (1n << 64n) - 1n],
    [1n << 80n, (1n << 80n) + 1n],
  ].flatMap(([admitted, replaced]) => ["dev", "ino"].flatMap((field) =>
    ["before-open", "open", "after-chmod"].map((stage) => ({ admitted, replaced, field, stage })),
  )))("rejects exact $field $admitted to $replaced at $stage without normalizing", ({ admitted, replaced, field, stage }) => {
    const f = fixture();
    const key = field as "dev" | "ino";
    f.state.named[key] = admitted;
    const original = f.state.named;
    const replacement = { ...original, [key]: replaced };
    if (stage === "before-open") {
      f.lstatSync.mockImplementationOnce(() => { f.state.named = replacement; return { ...original }; });
    } else if (stage === "open") {
      f.openSync.mockImplementation(() => { f.state.named = replacement; f.state.pinned = replacement; return 42; });
    } else {
      f.fchmodSync.mockImplementation(() => { f.state.pinned.mode = 0o40700n; f.state.named = replacement; });
    }
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(replacement.mode).toBe(0o40777n);
    expect(original.mode).toBe(stage === "after-chmod" ? 0o40700n : 0o40777n);
    expect(f.fchmodSync).toHaveBeenCalledTimes(stage === "after-chmod" ? 1 : 0);
    expect(f.closeSync).toHaveBeenCalledTimes(stage === "before-open" ? 0 : 1);
    expect(f.chmodSync).not.toHaveBeenCalled();
  });

  itPosix.each(["before-chmod", "chmod", "warning", "access"])("preserves a replacement introduced at %s and refuses the path", (stage) => {
    const f = fixture();
    const original = f.state.named;
    const replacement = exactTempStat(18n);
    if (stage === "before-chmod") {
      let reads = 0;
      f.lstatSync.mockImplementation(() => {
        const observed = { ...f.state.named };
        if (++reads === 3) f.state.named = replacement;
        return observed;
      });
    } else if (stage === "chmod") {
      f.fchmodSync.mockImplementation(() => {
        f.state.named = replacement;
        f.state.pinned.mode = 0o40700n;
      });
    } else if (stage === "warning") {
      f.warn.mockImplementation(() => { f.state.named = replacement; });
    } else {
      f.accessSync.mockImplementation(() => { f.state.named = replacement; });
    }
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(original.mode).toBe(0o40700n);
    expect(replacement.mode).toBe(0o40777n);
    expect(f.fchmodSync).toHaveBeenCalledExactlyOnceWith(42, 0o700);
    expect(f.chmodSync).not.toHaveBeenCalled();
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix.each(["EPERM", "EACCES", "ENOENT"])("accepts same-object concurrent repair after %s without warning", (code) => {
    const f = fixture();
    f.fchmodSync.mockImplementation(() => {
      f.state.pinned.mode = 0o40700n;
      throw tempError(code);
    });
    expect(f.resolve()).toBe(f.candidate);
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.accessSync).toHaveBeenCalledTimes(1);
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix("does not adopt a safe replacement after a denied chmod", () => {
    const f = fixture();
    f.fchmodSync.mockImplementation(() => {
      f.state.named = exactTempStat(18n, 0o40700n);
      throw tempError("EPERM");
    });
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.state.pinned.mode).toBe(0o40777n);
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.closeSync).toHaveBeenCalledTimes(1);
  });

  itPosix.each(["mode", "access", "owner"])("rejects an unsuccessful final %s check", (failure) => {
    const f = fixture();
    if (failure === "mode") f.fchmodSync.mockImplementation(() => undefined);
    if (failure === "access") f.accessSync.mockImplementation(() => { throw tempError("EACCES"); });
    if (failure === "owner") f.warn.mockImplementation(() => { f.state.pinned.uid = 502n; });
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix("retains admission and close failures beneath the ordinary public Error", () => {
    const f = fixture();
    const admission = new Error("fstat denied");
    const close = new Error("close denied");
    f.fstatSync.mockImplementation(() => { throw admission; });
    f.closeSync.mockImplementation(() => { throw close; });
    const failure = resolveFailure(f);
    expect(failure.constructor).toBe(Error);
    expect(failure.cause).toBeInstanceOf(AggregateError);
    expect((failure.cause as AggregateError).errors).toEqual([admission, close]);
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix("fails closed on a lone close error without retrying close", () => {
    const f = fixture();
    const close = new Error("close denied");
    f.closeSync.mockImplementation(() => { throw close; });
    const failure = resolveFailure(f);
    expect(failure.cause).toBe(close);
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix("does not forgive an unrelated chmod failure even if the object becomes safe", () => {
    const f = fixture();
    const error = tempError("EIO");
    f.fchmodSync.mockImplementation(() => { f.state.pinned.mode = 0o40700n; throw error; });
    const failure = resolveFailure(f);
    expect(failure.cause).toBe(error);
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix("preserves chmod and unsuccessful concurrent-repair verification failures", () => {
    const f = fixture();
    const chmod = tempError("EPERM");
    f.fchmodSync.mockImplementation(() => { throw chmod; });
    const failure = resolveFailure(f);
    expect(failure.cause).toBeInstanceOf(AggregateError);
    expect((failure.cause as AggregateError).errors[0]).toBe(chmod);
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  itPosix.each(["symlink", "foreign"])("does not trust a recursive-mkdir winner that is %s", (winner) => {
    const f = fixture();
    f.state.exists = false;
    f.mkdirSync.mockImplementation(() => {
      f.state.exists = true;
      f.state.named = exactTempStat();
      if (winner === "symlink") f.state.named.isSymbolicLink = () => true;
      else f.state.named.uid = 502n;
    });
    expect(f.resolve).toThrow("Unsafe fallback");
    expect(f.openSync).not.toHaveBeenCalled();
    expect(f.fchmodSync).not.toHaveBeenCalled();
    expect(f.chmodSync).not.toHaveBeenCalled();
  });
});
