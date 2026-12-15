import { createHash } from "node:crypto";
import fsSync from "node:fs";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { normalizeMaxBytes } from "./byte-budget.js";
import { FsSafeError } from "./errors.js";
import { getNativeBinding, selectNativeBinding, type NativeBinding } from "./native.js";
import { resolveReadOpenFlags } from "./read-open-flags.js";
import { inspectFileIdentitySync } from "./strict-file-identity.js";
import { assertNoWindowsPathAlias } from "./windows-path-alias.js";
import { assertZeroRangeSize, normalizeZeroRanges, zeroRangeStep, type ZeroRange } from "./zero-ranges.js";

export type Sha256FileInput = string | FileHandle;
export type Sha256FileSyncInput = string | number;

export type Sha256FileOptions = {
  maxBytes?: number;
  signal?: AbortSignal;
  /** Byte ranges hashed as zeros without being read. Disables native hashing. */
  zeroRanges?: readonly ZeroRange[];
};

export type Sha256FileResult = {
  bytes: number;
  digest: string;
};

// Idle storage is bounded independently of caller concurrency. A pending read
// retains its exclusive borrow until the async hasher settles.
const hashScratchBuffers: Buffer[] = [];

function takeHashScratch(size: number): Buffer {
  const index = hashScratchBuffers.findIndex((buffer) => buffer.length >= size);
  return index < 0 ? Buffer.allocUnsafe(size) : hashScratchBuffers.splice(index, 1)[0]!;
}

class HashScratch {
  #storage: Buffer;
  buffer: Buffer;

  constructor(size: number) {
    this.#storage = takeHashScratch(size);
    this.buffer = this.#storage.subarray(0, size);
  }

  grow(size: number): Buffer {
    const storage = takeHashScratch(size);
    this[Symbol.dispose]();
    this.#storage = storage;
    return this.buffer = storage.subarray(0, size);
  }

  [Symbol.dispose](): void {
    // Clear the used view before retention; a larger unused tail was cleared
    // by its previous borrower, without making tiny hashes clear large buffers.
    this.buffer.fill(0);
    hashScratchBuffers.push(this.#storage);
    hashScratchBuffers.sort((left, right) => left.length - right.length);
    if (hashScratchBuffers.length > 4) hashScratchBuffers.shift();
  }
}

export async function hashFileHandle(
  handle: FileHandle,
  native: NativeBinding | undefined = getNativeBinding(),
  { maxBytes = Infinity, signal, zeroRanges }: Sha256FileOptions = {},
  ownsPosition = false,
): Promise<Sha256FileResult> {
  signal?.throwIfAborted();
  const ranges = normalizeZeroRanges(zeroRanges);
  const stat = fsSync.fstatSync(handle.fd);
  if (!stat.isFile()) {
    throw new FsSafeError("not-file", "SHA-256 input is not a regular file");
  }
  if (stat.size > maxBytes) {
    throw new FsSafeError("too-large", `SHA-256 input exceeds ${maxBytes} bytes`);
  }
  const hasher = ranges.length === 0 ? selectNativeBinding(native, "sha256File") : undefined;
  if (hasher) {
    // A completed N-API task can mask later aborts on the same signal.
    const nativeSignal = signal ? AbortSignal.any([signal]) : undefined;
    try {
      const result = await hasher.sha256File(
        handle.fd,
        Number.isFinite(maxBytes) ? maxBytes : undefined,
        nativeSignal,
        ownsPosition,
      );
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      // N-API settles only after compute stops; never race descriptor cleanup.
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException | null)?.code === "too-large") {
        throw new FsSafeError("too-large", `SHA-256 input exceeds ${maxBytes} bytes`, { cause: error });
      }
      throw error;
    } finally {
      // Node retains composite signals while N-API's abort listener is attached.
      if (nativeSignal) nativeSignal.onabort = null;
    }
  }

  const hash = createHash("sha256");
  using scratch = new HashScratch(
    Math.min(256 * 1024, Math.max(1, stat.size + 1), maxBytes + 1),
  );
  let buffer = scratch.buffer;
  let position = 0;
  while (true) {
    signal?.throwIfAborted();
    const step = zeroRangeStep(ranges, position, Math.min(buffer.length, maxBytes - position + 1), stat.size);
    if ("zeros" in step) {
      assertZeroRangeSize(handle.fd, stat.size);
      if (step.zeros === 0) return { bytes: position, digest: hash.digest("hex") };
      hash.update(buffer.fill(0, 0, step.zeros).subarray(0, step.zeros));
      position += step.zeros;
      await yieldToEventLoop();
      continue;
    }
    const { bytesRead } = await handle.read(buffer, 0, step.read, position);
    signal?.throwIfAborted();
    if (bytesRead > maxBytes - position) {
      throw new FsSafeError("too-large", `SHA-256 input exceeds ${maxBytes} bytes`);
    }
    if (bytesRead === 0) {
      if (ranges.length > 0) assertZeroRangeSize(handle.fd, stat.size);
      return { bytes: position, digest: hash.digest("hex") };
    }
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
    // A full small buffer can mean growth or a virtual file with an unhelpful size.
    if (bytesRead === buffer.length && buffer.length < 64 * 1024) {
      buffer = scratch.grow(Math.min(64 * 1024, maxBytes + 1));
    }
  }
}

function hashPathIdentity(filePath: string, afterOpen = false): fsSync.BigIntStats {
  const stat = fsSync.lstatSync(filePath, { bigint: true });
  if (afterOpen && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new FsSafeError("path-mismatch", "SHA-256 path changed while opening");
  }
  if (stat.isSymbolicLink()) {
    throw new FsSafeError("symlink", "SHA-256 path must not be a symbolic link");
  }
  if (!stat.isFile()) {
    throw new FsSafeError("not-file", "SHA-256 path is not a regular file");
  }
  return stat;
}

function hashDescriptorIdentity(fd: number): fsSync.BigIntStats {
  const stat = fsSync.fstatSync(fd, { bigint: true });
  if (!stat.isFile()) {
    throw new FsSafeError("not-file", "SHA-256 path is not a regular file");
  }
  return stat;
}

function rethrowHashOpenError(error: unknown): never {
  if ((error as NodeJS.ErrnoException | null)?.code === "ELOOP") {
    throw new FsSafeError("symlink", "SHA-256 path must not be a symbolic link", {
      cause: error,
    });
  }
  throw error;
}

async function hashPath(
  filePath: string,
  options: Sha256FileOptions,
): Promise<Sha256FileResult> {
  assertNoWindowsPathAlias(filePath, "filesystem", "SHA-256 path uses a Windows filesystem namespace alias");
  const before = inspectFileIdentitySync(() => hashPathIdentity(filePath));

  let handle: FileHandle;
  try {
    options.signal?.throwIfAborted();
    handle = await fs.open(filePath, resolveReadOpenFlags());
  } catch (error) {
    rethrowHashOpenError(error);
  }

  let completed = false;
  try {
    options.signal?.throwIfAborted();
    const opened = inspectFileIdentitySync(() => hashDescriptorIdentity(handle.fd), before);
    inspectFileIdentitySync(() => hashPathIdentity(filePath, true), opened);
    // Only this overload owns the handle and its otherwise unobservable cursor.
    const result = await hashFileHandle(handle, getNativeBinding(), options, true);
    completed = true;
    return result;
  } finally {
    if (completed) await handle.close();
    else await handle.close().catch(() => undefined);
  }
}

export async function sha256File(
  input: Sha256FileInput,
  options: Sha256FileOptions = {},
): Promise<Sha256FileResult> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const normalized = {
    maxBytes: normalizeMaxBytes(options.maxBytes),
    signal,
    zeroRanges: normalizeZeroRanges(options.zeroRanges),
  };
  return typeof input === "string"
    ? await hashPath(input, normalized)
    : await hashFileHandle(input, getNativeBinding(), normalized);
}

function hashDescriptorSync(
  fd: number,
  { maxBytes = Infinity, signal, zeroRanges }: Sha256FileOptions,
): Sha256FileResult {
  signal?.throwIfAborted();
  const ranges = normalizeZeroRanges(zeroRanges);
  const stat = fsSync.fstatSync(fd);
  if (!stat.isFile()) {
    throw new FsSafeError("not-file", "SHA-256 input is not a regular file");
  }
  if (stat.size > maxBytes) {
    throw new FsSafeError("too-large", `SHA-256 input exceeds ${maxBytes} bytes`);
  }
  const hash = createHash("sha256");
  using scratch = new HashScratch(Math.min(256 * 1024, Math.max(1, stat.size + 1), maxBytes + 1));
  let buffer = scratch.buffer;
  let position = 0;
  while (true) {
    signal?.throwIfAborted();
    const step = zeroRangeStep(ranges, position, Math.min(buffer.length, maxBytes - position + 1), stat.size);
    if ("zeros" in step) {
      assertZeroRangeSize(fd, stat.size);
      if (step.zeros === 0) return { bytes: position, digest: hash.digest("hex") };
      hash.update(buffer.fill(0, 0, step.zeros).subarray(0, step.zeros));
      position += step.zeros;
      continue;
    }
    const bytesRead = fsSync.readSync(fd, buffer, 0, step.read, position);
    signal?.throwIfAborted();
    if (bytesRead > maxBytes - position) {
      throw new FsSafeError("too-large", `SHA-256 input exceeds ${maxBytes} bytes`);
    }
    if (bytesRead === 0) {
      if (ranges.length > 0) assertZeroRangeSize(fd, stat.size);
      return { bytes: position, digest: hash.digest("hex") };
    }
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
    if (bytesRead === buffer.length && buffer.length < 64 * 1024) {
      buffer = scratch.grow(Math.min(64 * 1024, maxBytes + 1));
    }
  }
}

function hashPathSync(filePath: string, options: Sha256FileOptions): Sha256FileResult {
  assertNoWindowsPathAlias(filePath, "filesystem", "SHA-256 path uses a Windows filesystem namespace alias");
  const before = inspectFileIdentitySync(() => hashPathIdentity(filePath));
  let fd: number;
  try {
    options.signal?.throwIfAborted();
    fd = fsSync.openSync(filePath, resolveReadOpenFlags());
  } catch (error) {
    rethrowHashOpenError(error);
  }
  let completed = false;
  try {
    options.signal?.throwIfAborted();
    const opened = inspectFileIdentitySync(() => hashDescriptorIdentity(fd), before);
    inspectFileIdentitySync(() => hashPathIdentity(filePath, true), opened);
    const result = hashDescriptorSync(fd, options);
    completed = true;
    return result;
  } finally {
    try { fsSync.closeSync(fd); } catch (error) { if (completed) throw error; }
  }
}

/** Hash synchronously from offset zero, retaining ownership and position of a borrowed fd. */
export function sha256FileSync(
  input: Sha256FileSyncInput,
  options: Sha256FileOptions = {},
): Sha256FileResult {
  const signal = options.signal;
  signal?.throwIfAborted();
  const normalized = {
    maxBytes: normalizeMaxBytes(options.maxBytes),
    signal,
    zeroRanges: normalizeZeroRanges(options.zeroRanges),
  };
  return typeof input === "string"
    ? hashPathSync(input, normalized)
    : hashDescriptorSync(input, normalized);
}
