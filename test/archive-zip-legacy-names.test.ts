import fs from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { extractArchive, loadZipArchiveWithPreflight, readArchiveEntry } from "../src/archive.js";
import { resolveTarMeterLimits } from "../src/archive-limits.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { writeArchive } from "./helpers/archive-input.js";
import { useRealTempDirs } from "./helpers/vitest.js";
import { fixtureCrc32, unicodePath, zipExtra, zipRecords } from "./helpers/zip-records.js";
import { loadTestNative } from "./helpers/native-probe.js";

const { tempRoot } = useRealTempDirs();
const native = loadTestNative("required-env");
afterEach(__resetFsSafeNativeConfigForTest);

async function fixture(bytes: Buffer) {
  const root = await tempRoot("zip-legacy-names-");
  return { ...await writeArchive(root, "input.zip", bytes), timeoutMs: 10000 };
}

function commentField(previous: Buffer, value: Buffer): Buffer {
  const header = Buffer.alloc(5); header[0] = 1; header.writeUInt32LE(fixtureCrc32(previous), 1);
  return zipExtra(0x6375, Buffer.concat([header, value]));
}

async function manifest(bytes: Buffer) {
  const owned = Buffer.allocUnsafeSlow(bytes.length); bytes.copy(owned);
  return (await native!.openZipBufferNative(owned, resolveTarMeterLimits())).entries;
}

describe.skipIf(!native)("native ZIP legacy name contract", () => {
  it.each(["require", "auto"] as const)("keeps CP437 for unflagged UTF-8-shaped bytes in %s", async mode => {
    configureFsSafeNative({ mode });
    const input = await fixture(zipRecords([{ name: Buffer.from("café"), body: "contents" }]));
    const calls: unknown[] = [];
    await extractArchive({ ...input, entryFilter: entry => { calls.push(entry); return "extract"; } });
    expect(calls).toEqual([{ path: "caf├⌐", kind: "file", size: 8 }]);
    expect(await fs.readdir(input.destDir)).toEqual(["caf├⌐"]);
    expect(await readArchiveEntry(input.archivePath, "caf├⌐", { maxBytes: 8 })).toEqual(Buffer.from("contents"));
    await expect(readArchiveEntry(input.archivePath, "café", { maxBytes: 8 })).rejects.toThrow("not found");
  });

  it("rejects a legacy/Unicode collision before callbacks and selected reads", async () => {
    configureFsSafeNative({ mode: "require" });
    const input = await fixture(zipRecords([
      { name: "keep" }, { name: Buffer.from("é") }, { name: "├⌐", flags: 0x800 },
    ]));
    const calls: unknown[] = [];
    await expect(extractArchive({ ...input, entryFilter: entry => { calls.push(entry); return "skip"; }, onFiltered: "skip-entry" }))
      .rejects.toMatchObject({ code: "entry-path" });
    await expect(readArchiveEntry(input.archivePath, "keep", { maxBytes: 7 })).rejects.toMatchObject({ code: "entry-path" });
    expect(calls).toEqual([]);
    expect(await fs.readdir(input.destDir)).toEqual([]);
  });

  it.each(["flag", "unicode"] as const)("retains an explicitly declared UTF-8 name via %s", async source => {
    configureFsSafeNative({ mode: "require" });
    const extra = unicodePath(Buffer.from("legacy"), "café");
    const record = source === "flag" ? { name: "café", flags: 0x800 }
      : { name: "legacy", extra, localExtra: extra };
    const input = await fixture(zipRecords([record]));
    await extractArchive(input);
    expect(await fs.readdir(input.destDir)).toEqual(["café"]);
    expect(await readArchiveEntry(input.archivePath, "café", { maxBytes: 7 })).toEqual(Buffer.from("payload"));
  });

  it.each([
    Buffer.from([0xff]), Buffer.from([0xc0, 0xae]), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from([0xe2, 0x82]),
  ])("fails closed on malformed flagged UTF-8 in the native metadata boundary: %j", async name => {
    const bytes = zipRecords([{ name, flags: 0x800 }]);
    await expect(manifest(bytes)).rejects.toThrow("archive-header-invalid");
  });

  it.each([0, 0x800])("retains native Unicode Path CRC rejection with flags %s", async flags => {
    const extra = unicodePath(Buffer.from("payload"), "different"); extra[5] ^= 1;
    const bytes = zipRecords([{ name: "payload", flags, extra }]);
    await expect(manifest(bytes)).rejects.toThrow("archive-header-invalid");
  });
});

describe.skipIf(!native)("native ZIP Unicode extra fields", () => {
  it.each(["crc", "utf8"] as const)("retains rejection of invalid Unicode Comment %s before callbacks and reads", async corruption => {
    configureFsSafeNative({ mode: "require" });
    const comment = Buffer.from("original comment");
    const extra = commentField(comment, corruption === "utf8" ? Buffer.from([0xff]) : Buffer.from("Unicode comment"));
    if (corruption === "crc") extra[5] ^= 1;
    const bytes = zipRecords([{ name: "payload", comment, extra }]);
    const input = await fixture(bytes), calls: unknown[] = [];
    await expect(extractArchive({ ...input, entryFilter: entry => { calls.push(entry); return "skip"; }, onFiltered: "skip-entry" }))
      .rejects.toMatchObject({ code: "GenericFailure" });
    await expect(readArchiveEntry(input.archivePath, "payload", { maxBytes: 7 })).rejects.toMatchObject({ code: "GenericFailure" });
    await expect(manifest(bytes)).rejects.toMatchObject({ code: "GenericFailure" });
    expect(calls).toEqual([]); expect(await fs.readdir(input.destDir)).toEqual([]);
  });

  it.each([
    { comment: Buffer.from("ASCII"), decoded: "ASCII", flags: 0 },
    { comment: Buffer.from([0x82]), decoded: "é", flags: 0 },
    { comment: Buffer.from("雪"), decoded: "雪", flags: 0x800 },
    { comment: Buffer.from([0xff]), decoded: "�", flags: 0x800 },
  ])("retains valid native decoded-comment CRC and field chaining: %j", async ({ comment, decoded, flags }) => {
    configureFsSafeNative({ mode: "require" });
    const extra = Buffer.concat([commentField(Buffer.from(decoded), Buffer.from("first")), commentField(Buffer.from("first"), Buffer.from("last"))]);
    const input = await fixture(zipRecords([{ name: "payload", comment, flags, extra }]));
    await extractArchive(input);
    expect(await readArchiveEntry(input.archivePath, "payload", { maxBytes: 7 })).toEqual(Buffer.from("payload"));
  });

  it("rejects duplicate critical fields publicly even when the native decoder selects the first Path", async () => {
    const extra = Buffer.concat([unicodePath(Buffer.from("payload"), "first"), unicodePath(Buffer.from("first"), "last")]);
    const bytes = zipRecords([{ name: "payload", extra }]);
    expect(await manifest(bytes)).toMatchObject([{ path: "first" }]);
    await expect(loadZipArchiveWithPreflight(bytes)).rejects.toMatchObject({ code: "archive-header-invalid" });
  });

  it("rejects a repeated Path field bound to an earlier name", async () => {
    const field = unicodePath(Buffer.from("payload"), "first");
    await expect(manifest(zipRecords([{ name: "payload", extra: Buffer.concat([field, field]) }])))
      .rejects.toMatchObject({ code: "GenericFailure" });
  });
});
