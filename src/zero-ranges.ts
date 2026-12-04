import fs from "node:fs";
import { FsSafeError } from "./errors.js";

export type ZeroRange = Readonly<{ offset: number; length: number }>;

const NO_ZERO_RANGES: readonly ZeroRange[] = Object.freeze([]);

/**
 * Validates caller ranges and returns them sorted and merged. Bytes inside a range
 * are never read and stand for zeros: regions another process may lock, such as
 * SQLite's lock bytes on Windows, that hold no content.
 */
export function normalizeZeroRanges(ranges: readonly ZeroRange[] | undefined): readonly ZeroRange[] {
  if (ranges === undefined) return NO_ZERO_RANGES;
  if (!Array.isArray(ranges)) throw new TypeError("zeroRanges must be an array");
  if (ranges.length === 0) return NO_ZERO_RANGES;
  const sorted = Array.from(ranges, ({ offset, length }: ZeroRange) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0 ||
      !Number.isSafeInteger(offset + length)) {
      throw new RangeError("zeroRanges entries need a non-negative safe offset and a positive safe length");
    }
    return { offset, length };
  }).sort((left, right) => left.offset - right.offset);
  const merged: { offset: number; length: number }[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.offset <= last.offset + last.length) {
      last.length = Math.max(last.length, range.offset + range.length - last.offset);
    } else {
      merged.push(range);
    }
  }
  return merged;
}

/**
 * The next step from `position` in a file of `size` bytes: a count of zero bytes standing
 * for a range, or the longest read of at most `length` bytes that enters no range.
 */
export function zeroRangeStep(
  ranges: readonly ZeroRange[],
  position: number,
  length: number,
  size: number,
): { zeros: number } | { read: number } {
  for (const range of ranges) {
    const end = range.offset + range.length;
    if (position >= end) continue;
    if (position >= range.offset) {
      // A zero count proves EOF by size; even an EOF probe must not touch a locked range.
      return { zeros: Math.min(length, Math.max(0, Math.min(end, size) - position)) };
    }
    return { read: Math.min(length, range.offset - position) };
  }
  return { read: length };
}

/** A skipped read cannot observe truncation, so fence substituted extents explicitly. */
export function assertZeroRangeSize(fd: number, size: number | bigint): void {
  if (fs.fstatSync(fd, { bigint: true }).size !== BigInt(size)) {
    throw new FsSafeError("path-mismatch", "file size changed while substituting zero ranges");
  }
}
