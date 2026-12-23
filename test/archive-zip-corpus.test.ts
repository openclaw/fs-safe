import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { syntheticCorpus } from "../scripts/zip-differential/corpus.mjs";
import { extractArchive, loadZipArchiveWithPreflight, readArchiveEntry } from "../src/archive.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { loadTestNative } from "./helpers/native-probe.js";
import { unicodePath, zipRecords, type ZipRecord } from "./helpers/zip-records.js";
import { writeArchive } from "./helpers/archive-input.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const corpus = new Map<string, Buffer>(syntheticCorpus().map((entry: { id: string; bytes: Buffer }) => [entry.id, entry.bytes]));
const { tempRoot } = useRealTempDirs();
const native = loadTestNative("required-env");
afterEach(__resetFsSafeNativeConfigForTest);

async function writeZip(bytes: Buffer) {
  return writeArchive(await tempRoot("zip-corpus-"), "input.zip", bytes);
}

async function corpusInput(id: string) {
  const bytes = corpus.get(id);
  if (!bytes) throw new Error(`missing corpus case: ${id}`);
  return { ...await writeZip(bytes), bytes, timeoutMs: 10_000 };
}

async function recordInput(records: ZipRecord[]) {
  return { ...await writeZip(zipRecords(records)), kind: "zip" as const };
}

for (const mode of ["off", "require"] as const) {
  describe.skipIf(mode === "require" && !native)(`generated ZIP corpus (${mode})`, () => {
    beforeEach(() => configureFsSafeNative({ mode }));

    it.each(["stored", "deflate", "descriptor", "zip64-descriptor", "zip64"])(
      "extracts and reads the complete payload: %s", async id => {
        const input = await corpusInput(id);
        await extractArchive(input);
        expect(await fs.readdir(input.destDir)).toEqual(["payload"]);
        expect(await fs.readFile(path.join(input.destDir, "payload"), "utf8")).toBe("payload");
        expect(await readArchiveEntry(input.archivePath, "payload", { maxBytes: 7 })).toEqual(Buffer.from("payload"));
      });
    it.each([
      ["utf8-invalid", "archive-header-invalid"], ["utf8-overlong", "archive-header-invalid"],
      ["unicode-bad-crc", "archive-header-invalid"], ["unicode-invalid-utf8", "archive-header-invalid"],
      ["parent", "entry-path"], ["absolute", "entry-path"], ["drive", "entry-path"], ["nul", "entry-path"],
      ["duplicate", "entry-path"], ["case-collision", "entry-path"], ["directory-file-collision", "entry-path"],
      ["local-central-name-mismatch", "archive-header-invalid"], ["overlapping-payloads", "archive-header-invalid"],
      ["huge-offset", "archive-header-invalid"], ["truncated-directory", "archive-header-invalid"],
    ])("rejects %s before callbacks or publication", async (id, code) => {
      const input = await corpusInput(id);
      const calls: unknown[] = [];
      await expect(loadZipArchiveWithPreflight(input.bytes)).rejects.toMatchObject({ code });
      await expect(extractArchive({ ...input, entryFilter: entry => { calls.push(entry); return "skip"; }, onFiltered: "skip-entry" }))
        .rejects.toMatchObject({ code });
      await expect(readArchiveEntry(input.archivePath, "payload", { maxBytes: 7 })).rejects.toMatchObject({ code });
      expect(calls).toEqual([]);
      expect(await fs.readdir(input.destDir)).toEqual([]);
    });
  });

  describe.skipIf(mode === "require" && !native)(`ZIP filter physical order (${mode})`, () => {
    beforeEach(() => configureFsSafeNative({ mode }));

    it.each([
      ["20", "2"],
      ["first", "20", "2", "last"],
      ["4294967295", "4294967294", "00", "0"],
    ])("selects the physical first record in %j", async (...names) => {
      const input = await recordInput(names.map(name => ({ name, body: `payload:${name}` })));
      const observed: string[] = [];
      await extractArchive({ ...input, onFiltered: "skip-entry", entryFilter: entry => {
        observed.push(entry.path);
        return observed.length === 1 ? "extract" : "skip";
      } });
      expect(observed).toEqual(names);
      expect(await fs.readdir(input.destDir)).toEqual([names[0]]);
      expect(await fs.readFile(path.join(input.destDir, names[0]!), "utf8")).toBe(`payload:${names[0]}`);
    });

    it("retains numeric Unicode names in physical order", async () => {
      const input = await recordInput(["20", "2"].map((name, index) => ({
        name: `legacy${index}`, extra: unicodePath(Buffer.from(`legacy${index}`), name), body: name,
      })));
      const observed: string[] = [];
      await extractArchive({ ...input, entryFilter: entry => { observed.push(entry.path); return "extract"; } });
      expect(observed).toEqual(["20", "2"]);
      expect(await fs.readFile(path.join(input.destDir, "20"), "utf8")).toBe("20");
      expect(await fs.readFile(path.join(input.destDir, "2"), "utf8")).toBe("2");
    });

    it("keeps pre-strip filter paths and independent concurrent archives", async () => {
      await Promise.all(["", "pkg/"].map(async prefix => {
        const names = [`${prefix}30`, `${prefix}3`];
        const input = await recordInput(names.map(name => ({ name })));
        const observed: string[] = [];
        await extractArchive({ ...input, stripComponents: prefix ? 1 : 0, entryFilter: entry => {
          observed.push(entry.path); return "extract";
        } });
        expect(observed).toEqual(names);
        expect((await fs.readdir(input.destDir)).sort()).toEqual(["3", "30"]);
      }));
    });

    it("preserves the filter error at the first physical record", async () => {
      const input = await recordInput([{ name: "20" }, { name: "2" }]);
      const failure = new Error("filter refused");
      const observed: string[] = [];
      await expect(extractArchive({ ...input, entryFilter: entry => {
        observed.push(entry.path); throw failure;
      } })).rejects.toBe(failure);
      expect(observed).toEqual(["20"]);
      expect(await fs.readdir(input.destDir)).toEqual([]);
    });
  });
}

it("preserves the public JSZip files object enumeration and mutation contract", async () => {
  const archive = await loadZipArchiveWithPreflight(zipRecords([{ name: "20" }, { name: "2" }]));
  expect(Object.keys(archive.files)).toEqual(["2", "20"]);
  const entry = archive.files["20"];
  delete archive.files["20"];
  archive.files["again"] = entry;
  expect(Object.keys(archive.files)).toEqual(["2", "again"]);
});

it.each([["./", "./"], [".\\", ".\\/"], [".", "./"], ["././", "./"]])("keeps an admitted root-directory marker relative: %s", async (name, listedName) => {
  configureFsSafeNative({ mode: "off" });
  const bytes = zipRecords([{ name, body: "", attributes: 0x41ed0010 }, { name: "payload", body: "contents" }]);
  const { archivePath, destDir } = await writeZip(bytes);
  const loaded = await loadZipArchiveWithPreflight(bytes);
  expect(loaded.files).toHaveProperty(listedName);
  expect(loaded.files).not.toHaveProperty("/");
  const calls: unknown[] = [];
  await extractArchive({ archivePath, destDir, timeoutMs: 10000,
    entryFilter: entry => { calls.push(entry); return "extract"; } });
  expect(calls).toEqual([{ path: "payload", kind: "file", size: 8 }]);
  expect(await fs.readdir(destDir)).toEqual(["payload"]);
  expect(await fs.readFile(path.join(destDir, "payload"), "utf8")).toBe("contents");
  expect(await readArchiveEntry(archivePath, "payload", { maxBytes: 8 })).toEqual(Buffer.from("contents"));
});

it.each(["/", "\\", "../", "C:/"])("still rejects unsafe directory markers before portable preflight: %s", async name => {
  configureFsSafeNative({ mode: "off" });
  const bytes = zipRecords([{ name, body: "", attributes: 0x41ed0010 }]);
  await expect(loadZipArchiveWithPreflight(bytes)).rejects.toMatchObject({ code: "entry-path" });
});

it("still rejects duplicate root-directory identities", async () => {
  configureFsSafeNative({ mode: "off" });
  const bytes = zipRecords(["./", "."].map(name => ({ name, body: "", attributes: 0x41ed0010 })));
  await expect(loadZipArchiveWithPreflight(bytes)).rejects.toMatchObject({ code: "entry-path" });
});
