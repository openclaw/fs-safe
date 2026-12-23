import { describe, expect, it } from "vitest";
import { resolveExtractLimits, resolveTarMeterLimits, type ArchiveExtractLimits } from "../src/archive-limits.js";
import { TarParserStream } from "../src/archive-tar-wasm.js";
import { tarFixture } from "./helpers/archive-fuzz.js";
import { paxArchive, paxHeader } from "./helpers/archive-pax.js";
import { malformedTarFraming } from "./helpers/archive-tar-framing.js";
import { meterTar } from "./helpers/archive-meter.js";

function meter(bytes: Buffer, chunkSize: number) {
  return meterTar(bytes, chunkSize, resolveTarMeterLimits({ maxMetaEntryBytes: 1024 }));
}

describe.each([1, 7, 511, 512, 513, 1023, 4096])("raw TAR meter chunks=%i", (chunkSize) => {
  it.each(malformedTarFraming)("rejects %s", async (_label, bytes) => {
    await expect(meter(bytes, chunkSize)).rejects.toMatchObject({ name: "ArchiveFormatError", code: "archive-header-invalid" });
  });

  it.each([0, 1, 511, 512, 513])("accepts empty EOF and %i trailing zero bytes unchanged", async (padding) => {
    const bytes = Buffer.alloc(1024 + padding);
    expect(await meter(bytes, chunkSize)).toEqual(bytes);
  });

  it("rejects an empty stream without an EOF marker", async () => {
    await expect(meter(Buffer.alloc(0), chunkSize)).rejects.toThrow("missing two-block TAR EOF");
  });

  it.each(["L", "K", "D"])("keeps payload-carrying GNU type %s unchanged", async (type) => {
    const bytes = tarFixture([
      { path: "metadata", body: "name\0", mutateHeader: (header) => { header[156] = type.charCodeAt(0); } },
      { path: "value", body: "ok" },
    ]);
    expect(await meter(bytes, chunkSize)).toEqual(bytes);
  });

  it("uses PAX effective size to find EOF without changing bytes", async () => {
    const bytes = paxArchive([["size", "700"]], Buffer.alloc(700), 1);
    expect(await meter(bytes, chunkSize)).toEqual(bytes);
  });

  it.each(["000000000007", " 0000000007 ", "7\0          "])("accepts octal size %j", async (field) => {
    const bytes = tarFixture([{ path: "value", body: "payload", mutateHeader: (header) => { header.write(field, 124, "ascii"); } }]);
    expect(await meter(bytes, chunkSize)).toEqual(bytes);
  });

  it("accepts a full-width positive base-256 file size", async () => {
    const bytes = tarFixture([{ path: "value", body: "payload", mutateHeader: (header) => {
      header.fill(0, 124, 136); header[124] = 0x80; header[135] = 7;
    } }]);
    expect(await meter(bytes, chunkSize)).toEqual(bytes);
  });
});

describe("raw TAR logical entry counts", () => {
  const member = { path: "first", body: "payload" };
  const header = (size: number) => tarFixture([{
    path: "second", mutateHeader: (block) => { block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii"); },
  }], false);
  const limits = { maxEntries: 1 };
  const cases: Array<[string, Buffer, ArchiveExtractLimits, string]> = [
    ["zero count", header(0), { ...limits, maxEntries: 0 }, "archive-entry-count-exceeds-limit"],
    ["second member", Buffer.concat([tarFixture([member], false), header(1)]), limits, "archive-entry-count-exceeds-limit"],
    ["smaller PAX size still counts", Buffer.concat([tarFixture([paxHeader([["size", "0"]])], false), header(700), header(1)]), limits, "archive-entry-count-exceeds-limit"],
  ];

  it.each(cases)("rejects %s before asking its producer for body bytes", async (_label, prefix, options, code) => {
    const meter = new TarParserStream(resolveTarMeterLimits(options));
    meter.resume();
    const error = new Promise<Error>((resolve) => meter.once("error", resolve));
    let bodyRequested = false;
    // The producer offers the next body only after admission acknowledges its
    // header. No body exists here: a late check would instead hit the tail trap.
    await new Promise<void>((resolve) => meter.write(prefix, (failure) => {
      if (!failure) { bodyRequested = true; meter.destroy(new Error("forbidden body tail")); }
      resolve();
    }));
    expect(await error).toMatchObject({ name: "ArchiveLimitError", code });
    expect(bodyRequested).toBe(false);
  });

  it("excludes PAX/GNU records and padding from logical counts", async () => {
    const bytes = Buffer.concat([
      tarFixture([paxHeader([["size", "0"]])], false), header(700),
      tarFixture([{ path: "LongName", type: "L", body: "name\0" }, { path: "LongLink", type: "K", body: "link\0" }, member]),
    ]);
    expect(await meterTar(bytes, bytes.length, resolveTarMeterLimits({ maxEntries: 2 }))).toEqual(bytes);
  });
});

const decodedError = { name: "ArchiveLimitError", code: "archive-decoded-size-exceeds-limit" };

function admit(bytes: Buffer, maxDecodedBytes: number, chunkSize = 511) {
  return meterTar(bytes, chunkSize, { ...resolveTarMeterLimits(), maxDecodedBytes });
}

describe("absolute decoded TAR admission", () => {
  it.each([
    [0, 0, 0], [1.9, 1, 1],
    [0xffff_ffff, 0xffff_ffff, 0xffff_ffff],
    [0x1_0000_0000, 0x1_0000_0000, 0xffff_ffff],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0xffff_ffff],
    [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER, 0xffff_ffff],
    [Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, 0xffff_ffff],
  ])("clamps every internal TAR limit for finite value=%s", (value, bytes, entries) => {
    const options = { maxEntries: value, maxEntryBytes: value, maxExtractedBytes: value, maxMetaEntryBytes: value, maxArchiveBytes: 0 };
    expect(resolveTarMeterLimits(options)).toEqual({
      maxEntries: entries,
      maxMetaEntryBytes: bytes, maxDecodedBytes: bytes,
      maxManifestBytes: value === 0 ? 0 : value < 2 ? 576 : 64 * 1024 * 1024,
    });
    // Payload limits remain exclusively in the accepted-entry policy.
    expect(resolveExtractLimits(options).maxEntryBytes).toBe(Math.floor(value));
    expect(resolveExtractLimits(options).maxExtractedBytes).toBe(Math.floor(value));
  });

  it.each([NaN, Infinity, -Infinity, -1, -0.5])("retains public defaulting for malformed value=%s", (value) => {
    expect(resolveTarMeterLimits({ maxEntries: value, maxEntryBytes: value, maxExtractedBytes: value, maxMetaEntryBytes: value, maxArchiveBytes: value }))
      .toEqual(resolveTarMeterLimits());
  });

  it.each([
    [{}, 768 * 1024 * 1024],
    [{ maxArchiveBytes: 0, maxExtractedBytes: 0 }, 0],
    [{ maxArchiveBytes: 1024, maxExtractedBytes: 7 }, 1031],
    [{ maxArchiveBytes: Number.MAX_SAFE_INTEGER - 7, maxExtractedBytes: 7 }, Number.MAX_SAFE_INTEGER],
    [{ maxArchiveBytes: Number.MAX_SAFE_INTEGER - 7, maxExtractedBytes: 8 }, Number.MAX_SAFE_INTEGER],
    [{ maxArchiveBytes: Number.MAX_VALUE, maxExtractedBytes: Number.MAX_VALUE }, Number.MAX_SAFE_INTEGER],
  ] as const)("derives a safely clamped ceiling from %j", (limits, expected) => {
    expect(resolveTarMeterLimits(limits).maxDecodedBytes).toBe(expected);
  });

  it.each([
    ["EOF zero padding", Buffer.alloc(512)],
    ["GNU metadata", tarFixture([{ path: "LongName", type: "L", body: "name\0" }, { path: "empty" }], false)],
    ["PAX metadata", tarFixture([paxHeader([["size", "0"]]), { path: "empty" }], false)],
  ] as const)("stops an unbounded %s tail at the ceiling plus one probe", async (_label, pattern) => {
    const ceiling = pattern.length * 4;
    const meter = new TarParserStream({ ...resolveTarMeterLimits(), maxDecodedBytes: ceiling });
    const error = new Promise<Error>((resolve) => meter.once("error", resolve));
    let forwarded = 0;
    meter.on("data", (chunk: Buffer) => { forwarded += chunk.length; });
    let supplied = 0;
    while (true) {
      if (supplied > ceiling) throw new Error("producer consumed forbidden tail");
      const length = Math.min(512, ceiling + 1 - supplied);
      const offset = supplied % pattern.length;
      const chunk = pattern.subarray(offset, offset + length);
      supplied += chunk.length;
      const failure = await new Promise<Error | null | undefined>((resolve) => meter.write(chunk, resolve));
      if (failure) break;
    }
    expect(await error).toMatchObject(decodedError);
    expect(supplied).toBe(ceiling + 1);
    expect(forwarded).toBe(ceiling);
  });

  const bytes = Buffer.concat([
    tarFixture([paxHeader([["path", "value"]]), { path: "raw", body: "payload" }, { path: "LongName", type: "L", body: "name\0" }, { path: "file" }]),
    Buffer.alloc(513),
  ]);
  it.each([0, 1, 511, 512, 513, 1023, 1024, 1536, bytes.length - 1])("charges headers, metadata, bodies, padding and EOF at ceiling=%i", async (ceiling) => {
    await expect(admit(bytes, ceiling)).rejects.toMatchObject(decodedError);
  });
  it("accepts a complete stream exactly at the ceiling", async () => {
    expect(await admit(bytes, bytes.length)).toEqual(bytes);
  });
  it.each([1, 512, 8192])("retains nonzero EOF framing errors with chunks=%i", async (chunkSize) => {
    const valid = tarFixture([{ path: "value" }]);
    await expect(admit(Buffer.concat([valid, Buffer.from([1])]), valid.length, chunkSize))
      .rejects.toMatchObject({ name: "ArchiveFormatError", code: "archive-header-invalid" });
  });
});
