import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { readArchiveEntry } from "../src/archive-read.js";
import * as tar from "tar";
import { createTarEntryPreflightChecker, extractArchive, type ArchiveEntryFilter } from "../src/archive.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __setNativeLoaderForTest, __resetNativeLoaderForTest } from "../src/native.js";
import { paxNative } from "./helpers/archive-pax-native.js";
import { tarFixture } from "./helpers/archive-fuzz.js";
import { modeArchive } from "./helpers/archive-modes.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const entry = { path: "value", type: "File", size: 5 };

afterEach(() => {
  vi.restoreAllMocks();
  __resetNativeLoaderForTest();
  __resetFsSafeNativeConfigForTest();
});

for (const mode of ["off", "require"] as const) {
  describe.runIf(mode === "off" || Boolean(paxNative))(`structural extraction options (${mode})`, () => {
    it.each((["tar", "zip"] as const).flatMap((kind) => [true, false].map((allowed) => ({ kind, allowed }))))(
      "extractArchive retains getter-backed $kind options (allowed=$allowed)", async ({ kind, allowed }) => {
      configureFsSafeNative({ mode });
      if (mode === "require") __setNativeLoaderForTest(() => paxNative!);
      const base = await tempRoot("fs-safe-extraction-options-");
      const archivePath = path.join(base, `archive.${kind}`);
      const destDir = path.join(base, "output");
      await fs.mkdir(destDir);
      await fs.writeFile(archivePath, await modeArchive(kind, [
        { path: "pkg/value", mode: 0o700 }, { path: "pkg/next", mode: 0o700 },
      ]));
      let entryUmask = 0o200;
      let maskReads = 0;
      const entryFilter = vi.fn<ArchiveEntryFilter>(() => {
        entryUmask = 0;
        return allowed ? "extract" : "skip";
      });
      class Options {
        get archivePath() { return archivePath; }
        get destDir() { return destDir; }
        get timeoutMs() { return 10_000; }
        get stripComponents() { return 1; }
        get limits() { return { maxEntries: 2, maxEntryBytes: 3 }; }
        get entryModes() { return "preserve" as const; }
        get entryUmask() { maskReads++; return entryUmask; }
        get entryFilter() { return entryFilter; }
        get onFiltered() { return "reject-archive" as const; }
      }
      if (allowed) {
        await extractArchive(new Options());
        for (const name of ["value", "next"]) {
          expect(await fs.readFile(path.join(destDir, name), "utf8")).toBe("NEW");
          if (process.platform !== "win32") expect((await fs.stat(path.join(destDir, name))).mode & 0o777).toBe(0o500);
        }
      } else {
        await expect(extractArchive(new Options())).rejects.toMatchObject({ code: "entry-filtered" });
        expect(await fs.readdir(destDir)).toEqual([]);
      }
      expect(maskReads).toBe(1);
      expect(entryFilter.mock.calls).toEqual((allowed ? ["pkg/value", "pkg/next"] : ["pkg/value"])
        .map((path) => [{ path, kind: "file", size: 3 }]));
    });
  });
}

it.each([-1, 0.5, 0o1000, NaN, Infinity, null, "077"])("rejects invalid entryUmask %s before reading an archive or calling policy", async (entryUmask) => {
  configureFsSafeNative({ mode: "off" });
  const base = await tempRoot("fs-safe-invalid-entry-umask-");
  const entryFilter = vi.fn<ArchiveEntryFilter>(() => "extract");
  const options = { archivePath: path.join(base, "missing.tar"), destDir: path.join(base, "missing-output"),
    timeoutMs: 10000, kind: "tar" as const, entryFilter };
  // Runtime callers need validation even when the input bypasses TypeScript.
  Object.defineProperty(options, "entryUmask", { value: entryUmask });
  await expect(extractArchive(options)).rejects.toBeInstanceOf(RangeError);
  expect(entryFilter).not.toHaveBeenCalled();
  expect(await fs.readdir(base)).toEqual([]);
});

describe("structural public preflight options", () => {
  it("reads inherited filters at each check rather than copying options", async () => {
    const rootDir = await tempRoot("fs-safe-preflight-filter-");
    let filter = vi.fn<ArchiveEntryFilter>(() => "extract");
    class Options {
      get rootDir() { return rootDir; }
      get entryFilter() { return filter; }
    }
    const check = createTarEntryPreflightChecker(new Options());
    expect(check(entry)).toBe(true);
    expect(filter).toHaveBeenCalledOnce();
    filter = vi.fn<ArchiveEntryFilter>(() => "skip");
    expect(() => check({ ...entry, path: "next" })).toThrow(expect.objectContaining({ code: "entry-filtered" }));
    expect(filter).toHaveBeenCalledOnce();
  });

  it("retains getter-backed limits, stripping and skip policy", async () => {
    const rootDir = await tempRoot("fs-safe-preflight-options-");
    class Limited {
      get rootDir() { return rootDir; }
      get limits() { return { maxEntries: 0 }; }
    }
    class Stripped {
      get rootDir() { return rootDir; }
      get stripComponents() { return 1; }
    }
    class Skipped {
      get rootDir() { return rootDir; }
      get entryFilter(): ArchiveEntryFilter { return () => "skip"; }
      get onFiltered() { return "skip-entry" as const; }
    }
    expect(() => createTarEntryPreflightChecker(new Limited())(entry))
      .toThrow(expect.objectContaining({ code: "archive-entry-count-exceeds-limit" }));
    expect(createTarEntryPreflightChecker(new Stripped())(entry)).toBe(false);
    expect(createTarEntryPreflightChecker(new Skipped())(entry)).toBe(false);
  });

  it.each([true, false])("custom extractor preserves getter policy (allowed=%s)", async (allowed) => {
    const rootDir = await tempRoot("fs-safe-preflight-extractor-");
    class Policy {
      get rootDir() { return rootDir; }
      get entryFilter(): ArchiveEntryFilter { return () => allowed ? "extract" : "skip"; }
    }
    class Options extends Policy {}
    const check = createTarEntryPreflightChecker(new Options());
    // The documented custom-extractor hook runs before node-tar starts member output.
    const extract = () => tar.extractSync({ cwd: rootDir, onEntry: check,
      input: tarFixture([{ path: "value", body: "synthetic" }]) });
    if (allowed) {
      extract();
      expect(await fs.readFile(path.join(rootDir, "value"), "utf8")).toBe("synthetic");
    } else {
      expect(extract).toThrow(expect.objectContaining({ code: "entry-filtered" }));
      expect(await fs.readdir(rootDir)).toEqual([]);
    }
  });
});

describe.each(["zip", "tar"] as const)("%s read option admission", kind => {
  async function fixture() {
    configureFsSafeNative({ mode: "off" });
    const dir = await tempRoot("fs-safe-read-options-");
    const archivePath = path.join(dir, `input.${kind}`);
    if (kind === "zip") {
      const zip = new JSZip();
      zip.file("value", "payload");
      await fs.writeFile(archivePath, await zip.generateAsync({ type: "nodebuffer" }));
    } else {
      await fs.writeFile(path.join(dir, "value"), "payload");
      await tar.c({ cwd: dir, file: archivePath }, ["value"]);
    }
    return archivePath;
  }

  it("retains the admitted byte limit across asynchronous input reads", async () => {
    const archivePath = await fixture();
    const options = { maxBytes: 1 };
    const operation = readArchiveEntry(archivePath, "value", options);
    options.maxBytes = 100;
    await expect(operation).rejects.toMatchObject({
      code: "archive-entry-extracted-size-exceeds-limit",
    });
  });

  it("selects a getter-backed byte limit once", async () => {
    const archivePath = await fixture();
    const limit = vi.fn(() => 7);
    await expect(readArchiveEntry(archivePath, "value", { get maxBytes() { return limit(); } }))
      .resolves.toEqual(Buffer.from("payload"));
    expect(limit).toHaveBeenCalledTimes(1);
  });
});
